/**
 * 主体校验单元测试：nonce 先占位后执行、失败组合锁定、成功清除历史失败、会话活跃时间节流。
 * 复用约定：直接构造独立 device-auth 域的校验服务，用 vi.fn 注入存储，不触碰任何云函数模块。
 * 关键约束：同一 nonce 的第二次请求必须在写库占位阶段就被拒；锁定维度必须是
 * 「clientId + 来源 IP」组合；lastSeenAt 按分钟节流更新，使 LRU 按真实活跃度淘汰。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ClientRecord, DeviceAuthStore } from '../../packages/device-auth/src'
import { assertNotDegraded, buildSignatureCanonical, createDeviceAuthLifecycle, createDeviceAuthVerification, type DeviceAuthVerification, encryptSecret } from '../../packages/device-auth/src'
import { isActionAllowed } from '../../packages/device-auth/src/authorization'
import { hmacSha256Hex } from '../../packages/runtime/src/middleware'
import { randomHex, sha256Hex } from '../../packages/device-auth/src/crypto'
import { createMemoryLockoutStore } from '../stubs/memory-lockout-store'

const CLIENT_ID = 'dev-a1b2c3'
const DEVICE_ID = 'device-a1b2c3'
const SECRET = 'f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778899aabbccddeeff00'
const MASTER_KEY = Buffer.alloc(32, 7)
const RAW_BODY = '{"account":"acct-demo","action":"demo.action","body":{}}'
const CLIENT_IP = '1.2.3.4'
const OTHER_IP = '5.6.7.8'
const WINDOW_SECONDS = 300

const getDoc = vi.fn()
const getClient = vi.fn()
const queryDocs = vi.fn()
const countDocs = vi.fn()
const countGroupedDocs = vi.fn()
const setDoc = vi.fn()
const insertDoc = vi.fn()
const updateDoc = vi.fn()
const updateWhere = vi.fn()
const appendWhereArray = vi.fn()
const updateWhereGt = vi.fn()
const invalidateClientCache = vi.fn()

const store: DeviceAuthStore = {
    getDoc,
    queryDocs,
    countDocs,
    countGroupedDocs,
    setDoc,
    insertDoc,
    updateDoc,
    updateWhere,
    appendWhereArray,
    updateWhereGt,
    getClient,
    invalidateClientCache,
}

const TEST_COLLECTIONS = {
    clients: 'test_clients',
    pairings: 'test_pairings',
    sessions: 'test_sessions',
    nonces: 'test_nonces',
} as const
const baseConfig = {
    masterKeys: [MASTER_KEY],
    signatureWindowSeconds: WINDOW_SECONDS,
    collections: TEST_COLLECTIONS,
    lockoutStore: createMemoryLockoutStore(),
}
const lifecycle = createDeviceAuthLifecycle(baseConfig, store)

/** 校验服务按用例重建：失败锁定落在内存存储上，状态必须与用例一一对应 */
let verifySignatureRequest: DeviceAuthVerification['verifySignatureRequest']
let verifySessionRequest: DeviceAuthVerification['verifySessionRequest']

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
        actions: ['demo.*'],
        accounts: ['acct-demo'],
        qps: 5,
        burst: 10,
        dailyQuota: { read: 5000, write: 300, upload: 100, publish: 5 },
        createdAt: 0,
        lastSeenAt: null,
    }
}

/** 按参考实现算签名 */
function sign(clientId: string, timestamp: string, nonce: string, rawBody: string, secret: string): string {
    const bodyDigest = sha256Hex(rawBody)
    return hmacSha256Hex(secret, buildSignatureCanonical(clientId, timestamp, nonce, bodyDigest))
}

/** 当前时间的秒级时间戳 */
function currentTimestamp(): string {
    return `${Math.floor(Date.now() / 1000)}`
}

/** 构造签名请求 */
function buildInput(timestamp: string, nonce: string, signature?: string, clientIp = CLIENT_IP) {
    return {
        clientId: CLIENT_ID,
        timestamp,
        nonce,
        signature: signature ?? sign(CLIENT_ID, timestamp, nonce, RAW_BODY, SECRET),
        rawBody: RAW_BODY,
        clientIp,
        action: 'demo.action',
        account: 'acct-demo',
    }
}

/** 记一次错误签名 */
async function failOnce(timestamp: string): Promise<void> {
    await expect(verifySignatureRequest(buildInput(timestamp, randomHex(16), '0'.repeat(64)))).rejects.toMatchObject({
        code: 'AUTH_INVALID',
    })
}

/** 构造会话记录 */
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
    const verification = createDeviceAuthVerification(
        { ...baseConfig, lockoutStore: createMemoryLockoutStore() },
        store,
        lifecycle,
    )
    verifySignatureRequest = verification.verifySignatureRequest
    verifySessionRequest = verification.verifySessionRequest
    getClient.mockResolvedValue({ record: makeClient(), isDegraded: false })
    insertDoc.mockResolvedValue(true)
})

describe('nonce 先占位后执行', () => {
    it('第一次验签成功后写出 clientId:nonce 主键占位', async () => {
        const timestamp = currentTimestamp()
        const nonce = randomHex(16)
        await expect(verifySignatureRequest(buildInput(timestamp, nonce))).resolves.toMatchObject({ kind: 'signature' })

        const call = insertDoc.mock.calls[0]
        expect(call?.[0]).toBe(TEST_COLLECTIONS.nonces)
        expect(call?.[1]).toBe(`${CLIENT_ID}:${nonce}`)
        expect(call?.[2]).toEqual(
            expect.objectContaining({ clientId: CLIENT_ID, nonce, expireAt: expect.any(Number) }),
        )
    })

    it('占位记录的 expireAt 取服务器时间与请求时间的较小上界', async () => {
        const timestamp = currentTimestamp()
        await expect(verifySignatureRequest(buildInput(timestamp, randomHex(16)))).resolves.toMatchObject({ kind: 'signature' })

        const payload = insertDoc.mock.calls[0]?.[2]
        const expireAt = payload?.['expireAt']
        const serverBound = Date.now() + 2 * WINDOW_SECONDS * 1000 + 60_000
        const requestBound = Number.parseInt(timestamp, 10) * 1000 + WINDOW_SECONDS * 1000 + 60_000
        expect(expireAt).toBeLessThanOrEqual(serverBound)
        expect(expireAt).toBeLessThanOrEqual(requestBound)
    })

    it('同一 nonce 第二次请求按重放拒绝', async () => {
        const timestamp = currentTimestamp()
        const nonce = randomHex(16)
        const input = buildInput(timestamp, nonce)
        await expect(verifySignatureRequest(input)).resolves.toMatchObject({ kind: 'signature' })

        insertDoc.mockResolvedValueOnce(false)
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
        getDoc.mockResolvedValue(makeSessionRecord(Date.now() - 120_000))
        await expect(verifySessionRequest({ sessionToken, action: 'demo.action', account: 'acct-demo' })).resolves.toMatchObject({
            kind: 'session',
        })
        await vi.waitFor(() => {
            expect(updateDoc).toHaveBeenCalledWith(
                TEST_COLLECTIONS.sessions,
                sha256Hex(sessionToken),
                expect.objectContaining({ lastSeenAt: expect.any(Number) }),
            )
        })
    })

    it('一分钟内已更新过则不再写库', async () => {
        const sessionToken = 'b'.repeat(64)
        getDoc.mockResolvedValue(makeSessionRecord(Date.now()))
        await expect(verifySessionRequest({ sessionToken, action: 'demo.action', account: 'acct-demo' })).resolves.toMatchObject({
            kind: 'session',
        })
        await Promise.resolve()
        expect(updateDoc).not.toHaveBeenCalled()
    })
})

describe('动作授权命名', () => {
    it('cloudbase/* 授权斜杠路径与点分动作，自管理端点仅放行显式枚举项', () => {
        expect(isActionAllowed(['cloudbase/*'], 'cloudbase/info')).toBe(true)
        expect(isActionAllowed(['cloudbase/*'], 'cloudbase.info')).toBe(true)
        expect(isActionAllowed([], 'device.auth/session')).toBe(true)
        expect(isActionAllowed([], 'device.auth/arbitrary')).toBe(false)
        expect(isActionAllowed(['cloudbase/*'], 'other/info')).toBe(false)
    })
})

describe('降级与非法配置', () => {
    it('档案动作含裸 * 时直接拒绝该设备', async () => {
        getClient.mockResolvedValue({ record: { ...makeClient(), actions: ['*'] }, isDegraded: false })

        await expect(verifySignatureRequest(buildInput(currentTimestamp(), randomHex(16)))).rejects.toMatchObject({
            code: 'AUTH_FORBIDDEN',
        })
    })

    it('档案降级时 assertNotDegraded 拒绝写操作', async () => {
        getClient.mockResolvedValue({ record: makeClient(), isDegraded: true })
        getDoc.mockResolvedValue(makeSessionRecord(Date.now()))

        const auth = await verifySessionRequest({ sessionToken: 'c'.repeat(64), action: 'demo.action', account: 'acct-demo' })

        expect(auth.isDegraded).toBe(true)
        expect(() => assertNotDegraded(auth)).toThrow('读取降级')
    })

    it('档案正常时 assertNotDegraded 放行', async () => {
        getDoc.mockResolvedValue(makeSessionRecord(Date.now()))

        const auth = await verifySessionRequest({ sessionToken: 'd'.repeat(64), action: 'demo.action', account: 'acct-demo' })

        expect(auth.isDegraded).toBe(false)
        expect(() => assertNotDegraded(auth)).not.toThrow()
    })
})
