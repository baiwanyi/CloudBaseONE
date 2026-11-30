/**
 * 会话停用单元测试：设备停用后档案缓存必须立即失效。
 * 复用约定：用 vi.mock 隔离 store，验证 disableClient 的写库顺序与缓存失效时机，
 * 真实集合上的配对、续期与吊销由 integration/session.test.ts 覆盖。
 * 关键约束：档案缓存 60 秒 TTL 不能拖慢停用生效；即使吊销会话中途失败，
 * 缓存也必须已经失效，后续请求回源读到 disabled。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { disableClient } from '../../../cloudbase/cloudfunctions/wechat/lib/session'
import { COLLECTIONS, invalidateClientCache, queryDocs, updateDoc } from '../../../cloudbase/cloudfunctions/wechat/lib/repository'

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
    queryDocs: vi.fn(),
    setDoc: vi.fn(),
    updateDoc: vi.fn(),
    updateWhere: vi.fn(),
    invalidateClientCache: vi.fn(),
}))

const mockedQueryDocs = vi.mocked(queryDocs)
const mockedUpdateDoc = vi.mocked(updateDoc)
const mockedInvalidate = vi.mocked(invalidateClientCache)

beforeEach(() => {
    vi.clearAllMocks()
    mockedQueryDocs.mockResolvedValue([{ _id: 'sess-1' }])
    mockedUpdateDoc.mockResolvedValue(1)
})

describe('停用设备即时生效', () => {
    it('先写 disabled 再失效档案缓存', async () => {
        await disableClient('dev-stop01')
        expect(mockedUpdateDoc).toHaveBeenCalledWith(COLLECTIONS.clients, 'dev-stop01', { status: 'disabled' })
        expect(mockedInvalidate).toHaveBeenCalledWith('dev-stop01')
    })

    it('缓存失效发生在吊销会话之前', async () => {
        await disableClient('dev-stop01')
        expect(mockedUpdateDoc.mock.calls[0]?.[0]).toBe(COLLECTIONS.clients)
        expect(mockedUpdateDoc.mock.calls[1]?.[0]).toBe(COLLECTIONS.sessions)
        const invalidateOrder = mockedInvalidate.mock.invocationCallOrder[0] ?? Number.MAX_SAFE_INTEGER
        const sessionUpdateOrder = mockedUpdateDoc.mock.invocationCallOrder[1] ?? Number.MAX_SAFE_INTEGER
        expect(invalidateOrder).toBeLessThan(sessionUpdateOrder)
    })

    it('吊销会话失败时档案缓存仍已失效', async () => {
        mockedQueryDocs.mockRejectedValueOnce(new Error('数据库不可用'))
        await expect(disableClient('dev-stop01')).rejects.toThrow('数据库不可用')
        expect(mockedInvalidate).toHaveBeenCalledWith('dev-stop01')
    })

    it('吊销该设备的全部 active 会话', async () => {
        mockedQueryDocs.mockResolvedValue([{ _id: 'sess-1' }, { _id: 'sess-2' }])
        await disableClient('dev-stop01')
        expect(mockedQueryDocs).toHaveBeenCalledWith(
            COLLECTIONS.sessions,
            { clientId: 'dev-stop01', status: 'active' },
            { limit: 50 },
        )
        expect(mockedUpdateDoc).toHaveBeenCalledWith(COLLECTIONS.sessions, 'sess-1', { status: 'revoked' })
        expect(mockedUpdateDoc).toHaveBeenCalledWith(COLLECTIONS.sessions, 'sess-2', { status: 'revoked' })
    })
})
