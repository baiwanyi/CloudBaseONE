/**
 * 准入保护单元测试：四档配额映射、稀缺档「预留 → 执行 → 回滚」、先自增后判断。
 * 复用约定：用 vi.mock 把 store 换成内存桩，验证的是 guard.ts 的配额状态机与动作表档位判定，
 * 真实集合上的并发行为仍由 integration/guard.test.ts 覆盖。
 * 关键约束：upload / publish 必须靠主键唯一性预留，失败后必须回滚；read / write 先自增后判断，
 * 允许超发至多「并发数 − 1」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveAction } from '../../../cloudbase/cloudfunctions/wechat/lib/actionRegistry'
import { consumeQuota, releaseQuota, resolveQuotaTier } from '../../../cloudbase/cloudfunctions/wechat/lib/admission'
import { COLLECTIONS } from '../../../cloudbase/cloudfunctions/wechat/lib/constants'
import { getDoc, incField, incWhereLessThan, insertDoc, removeDoc, updateWhere } from '../../../cloudbase/cloudfunctions/wechat/lib/repository'
import type { ClientRecord, DailyQuota } from '../../../cloudbase/cloudfunctions/wechat/types'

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
    incField: vi.fn(),
    incWhereLessThan: vi.fn(),
    insertDoc: vi.fn(),
    removeDoc: vi.fn(),
    updateDoc: vi.fn(),
    updateWhere: vi.fn(),
}))

const CLIENT_ID = 'dev-quota01'

const mockedGetDoc = vi.mocked(getDoc)
const mockedIncField = vi.mocked(incField)
const mockedIncWhereLessThan = vi.mocked(incWhereLessThan)
const mockedInsertDoc = vi.mocked(insertDoc)
const mockedRemoveDoc = vi.mocked(removeDoc)

/** 构造只关心配额的客户端档案 */
function makeClient(dailyQuota: DailyQuota): ClientRecord {
    return {
        _id: CLIENT_ID,
        deviceId: 'device-quota01',
        group: 'home',
        role: 'owner',
        deviceName: '配额测试设备',
        status: 'active',
        secretCipher: 'v1:cipher',
        secretCipherNext: null,
        actions: ['menu.*'],
        accounts: ['zhai-main'],
        qps: 5,
        burst: 10,
        dailyQuota,
        createdAt: 0,
        lastSeenAt: null,
    }
}

/** 取真实动作表里的规则，避免测试自造 ActionRule 与生产契约漂移 */
function actionRule(name: string) {
    const rule = resolveAction(name)
    if (rule === null) {
        throw new Error(`动作 ${name} 未在动作表登记`)
    }
    return rule
}

beforeEach(() => {
    vi.clearAllMocks()
    mockedGetDoc.mockResolvedValue({ count: 0 })
    mockedIncField.mockResolvedValue(undefined)
    mockedIncWhereLessThan.mockResolvedValue(1)
    mockedInsertDoc.mockResolvedValue(true)
    mockedRemoveDoc.mockResolvedValue(1)
})

describe('四档配额映射', () => {
    it('只读动作归 read 档', () => {
        expect(resolveQuotaTier(actionRule('menu.get'))).toBe('read')
    })

    it('写动作归 write 档', () => {
        expect(resolveQuotaTier(actionRule('menu.create'))).toBe('write')
    })

    it('上传动作归 upload 档', () => {
        expect(resolveQuotaTier(actionRule('material.add_material'))).toBe('upload')
    })

    it('发布动作归 publish 档', () => {
        expect(resolveQuotaTier(actionRule('freepublish.submit'))).toBe('publish')
    })
})

describe('稀缺档预留与回滚', () => {
    const fullQuota: DailyQuota = { read: 5000, write: 300, upload: 100, publish: 5 }

    it('upload 首次消耗写预留记录并原子扣减主计数', async () => {
        await consumeQuota(makeClient(fullQuota), 'upload', 'key-0001')
        expect(mockedInsertDoc).toHaveBeenCalledWith(
            COLLECTIONS.quota,
            expect.stringContaining(':reserve:key-0001'),
            expect.objectContaining({ count: 1, expireAt: expect.any(Number) }),
        )
        expect(mockedIncWhereLessThan).toHaveBeenCalledWith(
            COLLECTIONS.quota,
            expect.stringContaining(':upload'),
            'count',
            1,
            fullQuota.upload,
        )
    })

    it('原子判限未通过时不写预留记录并返回 429', async () => {
        mockedIncWhereLessThan.mockResolvedValueOnce(0)
        await expect(consumeQuota(makeClient(fullQuota), 'upload', 'key-0002')).rejects.toMatchObject({
            code: 'RATE_LIMITED',
        })
        expect(mockedInsertDoc).not.toHaveBeenCalledWith(
            COLLECTIONS.quota,
            expect.stringContaining(':reserve:'),
            expect.any(Object),
        )
    })

    it('同一幂等键重复预留被拒绝', async () => {
        mockedInsertDoc.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
        await expect(consumeQuota(makeClient(fullQuota), 'upload', 'key-0001')).rejects.toMatchObject({
            code: 'RATE_LIMITED',
        })
    })

    it('回滚删除预留记录并把主计数减一', async () => {
        await releaseQuota(makeClient(fullQuota), 'upload', 'key-0001')
        expect(mockedRemoveDoc).toHaveBeenCalledWith(COLLECTIONS.quota, expect.stringContaining(':reserve:key-0001'))
        expect(mockedIncField).toHaveBeenCalledWith(
            COLLECTIONS.quota,
            expect.stringContaining(':upload'),
            'count',
            -1,
            expect.any(Object),
        )
    })

    it('回滚后同一幂等键可以重新预留', async () => {
        await consumeQuota(makeClient(fullQuota), 'upload', 'key-0001')
        await releaseQuota(makeClient(fullQuota), 'upload', 'key-0001')
        mockedInsertDoc.mockClear()
        await expect(consumeQuota(makeClient(fullQuota), 'upload', 'key-0001')).resolves.toBeUndefined()
        expect(mockedInsertDoc).toHaveBeenCalledTimes(2)
    })

    it('稀缺档缺幂等键直接拒绝且不写库', async () => {
        await expect(consumeQuota(makeClient(fullQuota), 'publish', null)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' })
        expect(mockedInsertDoc).not.toHaveBeenCalled()
    })

    it('publish 档额度为 0 时直接拒绝且不写库', async () => {
        const client = makeClient({ read: 5000, write: 300, upload: 100, publish: 0 })
        await expect(consumeQuota(client, 'publish', 'key-0001')).rejects.toMatchObject({ code: 'RATE_LIMITED' })
        expect(mockedInsertDoc).not.toHaveBeenCalled()
    })
})

describe('普通档先自增后判断', () => {
    it('read 档主计数超过额度后返回 429', async () => {
        const client = makeClient({ read: 2, write: 0, upload: 0, publish: 0 })
        mockedGetDoc.mockResolvedValue({ count: 3 })
        await expect(consumeQuota(client, 'read', null)).rejects.toMatchObject({ code: 'RATE_LIMITED' })
        expect(mockedIncField).toHaveBeenCalled()
    })

    it('read 档未超额度时正常放行', async () => {
        const client = makeClient({ read: 2, write: 0, upload: 0, publish: 0 })
        mockedGetDoc.mockResolvedValue({ count: 2 })
        await expect(consumeQuota(client, 'read', null)).resolves.toBeUndefined()
    })

    it('read 档回滚是空操作', async () => {
        await expect(releaseQuota(makeClient({ read: 10, write: 0, upload: 0, publish: 0 }), 'read', 'key-0001')).resolves.toBeUndefined()
        expect(mockedRemoveDoc).not.toHaveBeenCalled()
        expect(mockedIncField).not.toHaveBeenCalled()
    })
})
