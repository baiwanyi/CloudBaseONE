/**
 * 主体校验单元测试：nonce 先占位后执行、失败组合锁定、成功清除历史失败、会话活跃时间节流。
 * 复用约定：用 vi.mock 把 store 换成内存桩，验证的是 auth.ts 的判定顺序与状态机，
 * 不触碰真实数据库；签名向量与签名.test.ts 共用同一构造方式。
 * 关键约束：同一 nonce 的第二次请求必须在写库占位阶段就被拒；锁定维度必须是
 * 「clientId + 来源 IP」组合；lastSeenAt 按分钟节流更新，使 LRU 按真实活跃度淘汰。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetFailureTable, verifySessionRequest, verifySignatureRequest } from '../../../cloudbase/cloudfunctions/wechat/lib/auth'
import { resetConfigCache } from '../../../cloudbase/cloudfunctions/wechat/lib/config'
import { buildSignatureCanonical, encryptSecret, hmacSha256Hex, randomHex, sha256Hex } from '../../../cloudbase/cloudfunctions/wechat/lib/crypto'
import { COLLECTIONS, getClient, getDoc, insertDoc, updateDoc } from '../../../cloudbase/cloudfunctions/wechat/lib/store'
import type { ClientRecord } from '../../../cloudbase/cloudfunctions/wechat/types'

vi.mock('../../../cloudbase/cloudfunctions/wechat/lib/store', () => ({
    COLLECTIONS: {
        clients: 'wx_clients',
        pairings: 'wx_pairings',
        sessions: 'wx_sessions',
        accounts: 'wx_accounts',
        tokens: 'wx_tokens',
        nonces: 'wx_nonces',
        idempotency: 'wx_idempotency',
        quota: 'wx_quota',
        ipGuard: 'wx_ip_guard',
        circuits: 'wx_circuits',
        logs: 'wx_request_logs',
    },
    getClient: vi.fn(),
    getDoc: vi.fn(),
    insertDoc: vi.fn(),
    queryDocs: vi.fn(),
    setDoc: vi.fn(),
    updateDoc: vi.fn(),
    updateWhere: vi.fn(),
    invalidateClientCache: vi.fn(),
}))

const CLIENT_ID = 'dev-a1b2c3'
const DEVICE_ID = 'device-a1b2c3'
const SECRET = 'f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778899aabbccddeeff00'
const MASTER_KEY = Buffer.alloc(32, 7)
const RAW_BODY = '{"account":"zhai-main","action":"draft.add","body":{"articles":[]}}'
const CLIENT_IP = '1.2.3.4'
const OTHER_IP = '5.6.7.8'
const WINDOW_SECONDS = 300

const mockedGetClient = vi.mocked(getClient)
const mockedGetDoc = vi.mocked(getDoc)
const mockedInsertDoc = vi.mocked(insertDoc)
const mockedUpdateDoc = vi.mocked(updateDoc)

/** 构造符合 ClientRecord 契约的客户端档案 */
function makeClient(): ClientRecord {
    return {
        _id: CLIENT_ID,
        deviceId: DEVICE_ID,
        group: 'home',
        role: 'owner',
        deviceName: '测试设备',
        status: 'active',
        secretCipher: encryptSecret(SECRET, MASTER_KEY),
        secretCipherNext: null,
        actions: ['menu.*', 'draft.*'],
        accounts: ['zhai-main'],
        qps: 5,
        burst: 10,
        dailyQuota: { read: 5000, write: 300, upload: 100, publish: 5 },
        failedAttempts: 0,
        createdAt: 0,
        lastSeenAt: null,
    }
}

/** 按附录 B 的参考实现算签名 */
function sign(clientId: string, timestamp: string, nonce: string, rawBody: string, secret: string): string {
    const bodyDigest = sha256Hex(rawBody)
    return hmacSha256Hex(secret, buildSignatureCanonical(clientId, timestamp, nonce, bodyDigest))
}

/** 当前时间的秒级时间戳，保证落在签名窗口内 */
function currentTimestamp(): string {
    return `${Math.floor(Date.now() / 1000)}`
}

/** 构造签名请求：signature 缺省为合法签名 */
function buildInput(timestamp: string, nonce: string, signature?: string, clientIp = CLIENT_IP) {
    return {
        clientId: CLIENT_ID,
        timestamp,
        nonce,
        signature: signature ?? sign(CLIENT_ID, timestamp, nonce, RAW_BODY, SECRET),
        rawBody: RAW_BODY,
        clientIp,
    }
}

/** 记一次错误签名 */
async function failOnce(timestamp: string): Promise<void> {
    await expect(verifySignatureRequest(buildInput(timestamp, randomHex(16), '0'.repeat(64)))).rejects.toMatchObject({
        code: 'AUTH_INVALID',
    })
}

/** 构造会话记录：lastSeenAt 可控，用于验证分钟节流 */
function makeSessionRecord(lastSeenAt: number): Record<string, unknown> {
    return {
        clientId: CLIENT_ID,
        status: 'active',
        expiresAt: Date.now() + 7_200_000,
        deviceId: DEVICE_ID,
        refreshHash: 'refresh-hash',
        refreshExpiresAt: Date.now() + 30 * 86_400_000,
        lastSeenAt,
        ua: 'vscode/1.0',
        createdAt: 0,
    }
}

beforeEach(() => {
    vi.clearAllMocks()
    resetFailureTable()
    process.env['CLOUDBASE_MASTER_KEY'] = MASTER_KEY.toString('base64')
    process.env['CLOUDBASE_SIGNATURE_WINDOW'] = `${WINDOW_SECONDS}`
    resetConfigCache()
    mockedGetClient.mockResolvedValue({ record: makeClient(), isDegraded: false })
    mockedInsertDoc.mockResolvedValue(true)
})

describe('nonce 先占位后执行', () => {
    it('第一次验签成功后写出 clientId:nonce 主键占位', async () => {
        const timestamp = currentTimestamp()
        const nonce = randomHex(16)
        await expect(verifySignatureRequest(buildInput(timestamp, nonce))).resolves.toMatchObject({ kind: 'signature' })

        const call = mockedInsertDoc.mock.calls[0]
        expect(call?.[0]).toBe(COLLECTIONS.nonces)
        expect(call?.[1]).toBe(`${CLIENT_ID}:${nonce}`)
        expect(call?.[2]).toEqual(
            expect.objectContaining({ clientId: CLIENT_ID, nonce, expireAt: expect.any(Number) }),
        )
    })

    it('占位记录的 expireAt 覆盖两个时间窗加 60 秒', async () => {
        const before = Date.now()
        const timestamp = currentTimestamp()
        await expect(verifySignatureRequest(buildInput(timestamp, randomHex(16)))).resolves.toMatchObject({ kind: 'signature' })

        const payload = mockedInsertDoc.mock.calls[0]?.[2]
        const expireAt = payload?.['expireAt']
        const expected = 2 * WINDOW_SECONDS * 1000 + 60_000
        expect(expireAt).toBeGreaterThanOrEqual(before + expected)
        expect(expireAt).toBeLessThanOrEqual(Date.now() + expected)
    })

    it('同一 nonce 第二次请求按重放拒绝', async () => {
        const timestamp = currentTimestamp()
        const nonce = randomHex(16)
        const input = buildInput(timestamp, nonce)
        await expect(verifySignatureRequest(input)).resolves.toMatchObject({ kind: 'signature' })

        // 主键冲突即视为重放，不进入「先查后写」的竞态窗口
        mockedInsertDoc.mockResolvedValueOnce(false)
        await expect(verifySignatureRequest(input)).rejects.toMatchObject({ code: 'AUTH_INVALID' })
    })
})

describe('签名失败组合锁定', () => {
    it('同一 clientId + IP 累计 5 次失败后正确签名也被锁定', async () => {
        const timestamp = currentTimestamp()
        for (let index = 0; index < 5; index += 1) {
            await failOnce(timestamp)
        }
        await expect(verifySignatureRequest(buildInput(timestamp, randomHex(16)))).rejects.toMatchObject({
            code: 'RATE_LIMITED',
        })
    })

    it('另一来源 IP 的同一 clientId 不受锁定影响', async () => {
        const timestamp = currentTimestamp()
        for (let index = 0; index < 5; index += 1) {
            await failOnce(timestamp)
        }
        await expect(verifySignatureRequest(buildInput(timestamp, randomHex(16)))).rejects.toMatchObject({
            code: 'RATE_LIMITED',
        })
        await expect(verifySignatureRequest(buildInput(timestamp, randomHex(16), undefined, OTHER_IP))).resolves.toMatchObject({
            kind: 'signature',
        })
    })

    it('签名成功后清除该组合的历史失败计数', async () => {
        const timestamp = currentTimestamp()
        for (let index = 0; index < 4; index += 1) {
            await failOnce(timestamp)
        }
        await expect(verifySignatureRequest(buildInput(timestamp, randomHex(16)))).resolves.toMatchObject({ kind: 'signature' })
        for (let index = 0; index < 4; index += 1) {
            await failOnce(timestamp)
        }
        await expect(verifySignatureRequest(buildInput(timestamp, randomHex(16)))).resolves.toMatchObject({ kind: 'signature' })
    })
})

describe('会话活跃时间', () => {
    it('校验成功后异步更新 lastSeenAt', async () => {
        const sessionToken = 'a'.repeat(64)
        mockedGetDoc.mockResolvedValue(makeSessionRecord(Date.now() - 120_000))
        await expect(verifySessionRequest({ sessionToken, action: null, account: null })).resolves.toMatchObject({
            kind: 'session',
        })
        await vi.waitFor(() => {
            expect(mockedUpdateDoc).toHaveBeenCalledWith(
                COLLECTIONS.sessions,
                sha256Hex(sessionToken),
                expect.objectContaining({ lastSeenAt: expect.any(Number) }),
            )
        })
    })

    it('一分钟内已更新过则不再写库', async () => {
        const sessionToken = 'b'.repeat(64)
        mockedGetDoc.mockResolvedValue(makeSessionRecord(Date.now()))
        await expect(verifySessionRequest({ sessionToken, action: null, account: null })).resolves.toMatchObject({
            kind: 'session',
        })
        await Promise.resolve()
        expect(mockedUpdateDoc).not.toHaveBeenCalled()
    })
})
