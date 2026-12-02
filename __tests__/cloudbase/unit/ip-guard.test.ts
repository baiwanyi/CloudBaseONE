/**
 * IP 名单单元测试：手动封禁时长与 TTL 对齐、鉴权失败阶段二判定。
 * 复用约定：用 vi.mock 隔离 store，验证 addNameEntry 写入封禁记录的字段语义，
 * 真实名单读写与阶梯封禁由 integration/ip-guard.test.ts 覆盖。
 * 关键约束：自动封禁有 24 小时误封保护，手动封禁默认 7 天且不受该上限影响；
 * TTL 必须覆盖 blockedUntil，否则记录先被清理，7 天封禁实际只维持到 TTL。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { addNameEntry, guardAfterAuthFailure, listNameEntries, resetIpGuard } from '../../../cloudbase/cloudfunctions/wechat/lib/ipPolicy'
import { COLLECTIONS } from '../../../cloudbase/cloudfunctions/wechat/lib/constants'
import { getDoc, queryDocs, setDoc } from '../../../cloudbase/cloudfunctions/wechat/lib/repository'

vi.mock('../../../cloudbase/cloudfunctions/wechat/lib/repository', () => ({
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
    getDoc: vi.fn(),
    setDoc: vi.fn(),
    queryDocs: vi.fn(),
    removeDoc: vi.fn(),
}))

const DAY_MS = 86_400_000
const mockedGetDoc = vi.mocked(getDoc)
const mockedSetDoc = vi.mocked(setDoc)
const mockedQueryDocs = vi.mocked(queryDocs)

/** 取写入名单记录的第三个参数 */
function writtenRecord(): Record<string, unknown> | undefined {
    return mockedSetDoc.mock.calls[0]?.[2]
}

beforeEach(() => {
    vi.clearAllMocks()
    resetIpGuard()
    mockedGetDoc.mockResolvedValue(null)
})

describe('手动封禁时长', () => {
    it('默认封禁 7 天，TTL 与 blockedUntil 一致', async () => {
        const before = Date.now()
        await addNameEntry('1.2.3.4', 'block', null, '手动封禁')
        const record = writtenRecord()
        expect(record?.['level']).toBe('block')
        expect(record?.['blockedUntil']).toBeGreaterThanOrEqual(before + 7 * DAY_MS)
        expect(record?.['expireAt']).toBe(record?.['blockedUntil'])
    })

    it('显式 1 小时封禁的 TTL 与 blockedUntil 一致', async () => {
        const before = Date.now()
        await addNameEntry('1.2.3.4', 'block', 3600, '短时封禁')
        const record = writtenRecord()
        expect(record?.['expireAt']).toBe(record?.['blockedUntil'])
        expect(record?.['blockedUntil']).toBeLessThan(before + 2 * 3600_000)
    })

    it('显式超过 7 天的封禁被压到 7 天上限', async () => {
        await addNameEntry('1.2.3.4', 'block', 30 * 86_400, '长期封禁')
        const record = writtenRecord()
        expect(record?.['expireAt']).toBe(record?.['blockedUntil'])
        expect(record?.['blockedUntil']).toBeLessThanOrEqual(Date.now() + 7 * DAY_MS)
    })

    it('已有记录的 firstSeenAt 被保留', async () => {
        mockedGetDoc.mockResolvedValue({ firstSeenAt: 1234, level: 'block' })
        await addNameEntry('1.2.3.4', 'block', 3600, '再次封禁')
        expect(writtenRecord()?.['firstSeenAt']).toBe(1234)
    })

    it('白名单不带 blockedUntil 与 expireAt', async () => {
        await addNameEntry('1.2.3.4', 'allow', null, '运维逃生通道')
        const record = writtenRecord()
        expect(record?.['level']).toBe('allow')
        expect(record?.['blockedUntil']).toBeNull()
        expect(record?.['expireAt']).toBeNull()
    })
})

describe('名单分页', () => {
    it('首页不传游标且按 lastSeenAt 倒序取 limit 条', async () => {
        mockedQueryDocs.mockResolvedValue([])
        await listNameEntries('block', 20, null)
        expect(mockedQueryDocs).toHaveBeenCalledWith(
            COLLECTIONS.ipGuard,
            { level: 'block' },
            { limit: 20, orderByField: 'lastSeenAt', orderDirection: 'desc' },
        )
    })

    it('后续页把游标下推为 lastSeenAt < cursor', async () => {
        mockedQueryDocs.mockResolvedValue([])
        await listNameEntries('allow', 50, 1234)
        expect(mockedQueryDocs).toHaveBeenCalledWith(
            COLLECTIONS.ipGuard,
            { level: 'allow' },
            {
                limit: 50,
                orderByField: 'lastSeenAt',
                orderDirection: 'desc',
                lessThan: { field: 'lastSeenAt', value: 1234 },
            },
        )
    })
})

describe('鉴权失败阶段二', () => {
    it('命中有效黑名单时抛 IP_BLOCKED', async () => {
        const until = Date.now() + 60_000
        mockedGetDoc.mockResolvedValue({
            level: 'block',
            blockedUntil: until,
            strikeCount: 1,
            reason: '手动封禁',
            firstSeenAt: 0,
            lastSeenAt: 0,
            expireAt: until,
        })
        await expect(guardAfterAuthFailure('1.2.3.4', 'signature')).rejects.toMatchObject({ code: 'IP_BLOCKED' })
    })

    it('白名单来源直接放行且不写库', async () => {
        mockedGetDoc.mockResolvedValue({ level: 'allow', blockedUntil: null, strikeCount: 0 })
        await expect(guardAfterAuthFailure('2.3.4.5', 'signature')).resolves.toBeUndefined()
        expect(mockedSetDoc).not.toHaveBeenCalled()
    })

    it('未达阈值时放行，由调用方抛原鉴权失败', async () => {
        await expect(guardAfterAuthFailure('3.4.5.6', 'signature')).resolves.toBeUndefined()
        expect(mockedSetDoc).not.toHaveBeenCalled()
    })

    it('配对码错误第 6 次触发硬封', async () => {
        for (let index = 0; index < 5; index += 1) {
            await expect(guardAfterAuthFailure('4.5.6.7', 'pairing')).resolves.toBeUndefined()
        }
        await expect(guardAfterAuthFailure('4.5.6.7', 'pairing')).rejects.toMatchObject({ code: 'IP_BLOCKED' })
    })

    it('签名失败第 11 次触发硬封', async () => {
        for (let index = 0; index < 10; index += 1) {
            await expect(guardAfterAuthFailure('5.6.7.8', 'signature')).resolves.toBeUndefined()
        }
        await expect(guardAfterAuthFailure('5.6.7.8', 'signature')).rejects.toMatchObject({ code: 'IP_BLOCKED' })
    })
})
