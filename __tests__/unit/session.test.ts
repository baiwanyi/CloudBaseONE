/**
 * 会话停用单元测试：设备停用后档案缓存必须立即失效，设备列表按偏移分页且会话计数下推存储。
 * 复用约定：直接构造独立 device-auth 域的生命周期服务，用 vi.fn 注入 store 验证写库顺序与缓存失效时机。
 * 关键约束：档案缓存 60 秒 TTL 不能拖慢停用生效；即使吊销会话中途失败，缓存也必须已经失效；
 * 设备列表不得退回「拉全量再内存分页」，会话计数必须走一次分组聚合。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createDeviceAuthLifecycle, type DeviceAuthStore } from '../../packages/device-auth/src'
import { createMemoryLockoutStore } from '../stubs/memory-lockout-store'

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
const lifecycle = createDeviceAuthLifecycle(
    {
        masterKeys: [Buffer.alloc(32, 7)],
        signatureWindowSeconds: 300,
        collections: TEST_COLLECTIONS,
        lockoutStore: createMemoryLockoutStore(),
    },
    store,
)

beforeEach(() => {
    vi.resetAllMocks()
    // 默认返回空页：会话上限复核等额外查询不会干扰单次 mockResolvedValueOnce 的用例
    queryDocs.mockResolvedValue([])
    updateWhere.mockResolvedValue(1)
    updateDoc.mockResolvedValue(1)
    getDoc.mockResolvedValue(null)
})

describe('disableClient', () => {
    it('先写 disabled，再失效缓存，最后批量吊销全部会话', async () => {
        await lifecycle.disableClient('dev-1')

        expect(updateDoc).toHaveBeenNthCalledWith(1, TEST_COLLECTIONS.clients, 'dev-1', { status: 'disabled' })
        expect(invalidateClientCache).toHaveBeenCalledWith('dev-1')
        expect(updateWhere).toHaveBeenCalledWith(
            TEST_COLLECTIONS.sessions,
            { clientId: 'dev-1', status: 'active' },
            { status: 'revoked', expireAt: expect.any(Number) },
        )
    })

    it('吊销会话失败不回滚设备停用与缓存失效', async () => {
        updateWhere.mockRejectedValueOnce(new Error('write failed'))

        await expect(lifecycle.disableClient('dev-1')).rejects.toThrow('write failed')
        expect(invalidateClientCache).toHaveBeenCalledWith('dev-1')
    })

    it('无活跃会话时仍然停用设备并失效缓存', async () => {
        await lifecycle.disableClient('dev-1')

        expect(updateDoc).toHaveBeenCalledTimes(1)
        expect(invalidateClientCache).toHaveBeenCalledWith('dev-1')
    })

    it('只吊销目标设备的会话', async () => {
        await lifecycle.disableClient('dev-1')

        expect(updateWhere).toHaveBeenCalledWith(
            TEST_COLLECTIONS.sessions,
            { clientId: 'dev-1', status: 'active' },
            { status: 'revoked', expireAt: expect.any(Number) },
        )
        expect(updateDoc).toHaveBeenCalledTimes(1)
    })
})

describe('listDevices', () => {
    it('按偏移分页，活跃会话计数下推给存储层', async () => {
        queryDocs.mockResolvedValueOnce([
            { _id: 'dev-1', deviceName: '客厅', status: 'active', lastSeenAt: 100 },
            { _id: 'dev-2', deviceName: '书房', status: 'disabled', lastSeenAt: null },
        ])
        countGroupedDocs.mockResolvedValueOnce({ 'dev-1': 2, 'dev-2': 0 })

        const devices = await lifecycle.listDevices('home', 20, 40)

        expect(queryDocs).toHaveBeenCalledWith(
            TEST_COLLECTIONS.clients,
            { group: 'home' },
            { limit: 20, skip: 40, orderByField: 'lastSeenAt', orderDirection: 'desc' },
        )
        expect(countGroupedDocs).toHaveBeenCalledWith(TEST_COLLECTIONS.sessions, { status: 'active' }, 'clientId')
        expect(devices.map((item) => item.activeSessions)).toEqual([2, 0])
        expect(devices.map((item) => item.deviceName)).toEqual(['客厅', '书房'])
    })

    it('首页游标为空时从第 0 条开始，且空页不触发会话计数', async () => {
        queryDocs.mockResolvedValueOnce([])

        const devices = await lifecycle.listDevices('home', 20, null)

        expect(queryDocs).toHaveBeenCalledWith(
            TEST_COLLECTIONS.clients,
            { group: 'home' },
            { limit: 20, skip: 0, orderByField: 'lastSeenAt', orderDirection: 'desc' },
        )
        expect(devices).toEqual([])
        expect(countGroupedDocs).not.toHaveBeenCalled()
    })
})

describe('refreshSession', () => {
    /** 构造一条续期可用的会话记录 */
    const activeSession = () => ({
        _id: 'session-1',
        clientId: 'dev-1',
        deviceId: 'device-1',
        status: 'active',
        refreshExpiresAt: Date.now() + 60_000,
    })

    it('先写新会话再撤销旧会话，避免中途失败把用户强制登出', async () => {
        queryDocs.mockResolvedValueOnce([activeSession()])
        getDoc.mockResolvedValueOnce({ _id: 'dev-1', status: 'active' })
        updateWhere.mockResolvedValueOnce(1)

        const grant = await lifecycle.refreshSession('refresh-token', 'ua')

        expect(grant.sessionToken).toHaveLength(64)
        expect(grant.refreshToken).toHaveLength(64)
        expect(updateWhere).toHaveBeenCalledWith(
            TEST_COLLECTIONS.sessions,
            { _id: 'session-1', status: 'active' },
            expect.objectContaining({ status: 'revoked' }),
        )
        // 旧会话只需保留到宽限期结束：expireAt 应接近当前时间而非 30 天后
        const patch = updateWhere.mock.calls[0]?.[2]
        const expireAt = patch === undefined ? undefined : patch['expireAt']
        expect(typeof expireAt).toBe('number')
        expect(expireAt).toBeLessThanOrEqual(Date.now() + 61_000)
        expect(setDoc.mock.invocationCallOrder[0]).toBeLessThan(updateWhere.mock.invocationCallOrder[0] ?? 0)
    })

    it('绑定设备标识的续期拒绝跨设备令牌', async () => {
        queryDocs.mockResolvedValueOnce([activeSession()])

        await expect(lifecycle.refreshSessionForClient('dev-2', 'refresh-token', 'ua'))
            .rejects.toMatchObject({ code: 'AUTH_FORBIDDEN' })
        expect(setDoc).not.toHaveBeenCalled()
        expect(updateWhere).not.toHaveBeenCalled()
    })

    it('轮换宽限期内重复提交按安全重试处理，且只能重试一次', async () => {
        const revokedSession = {
            ...activeSession(),
            status: 'revoked',
            rotatedAt: Date.now() - 1_000,
            graceConsumedAt: null,
        }
        queryDocs.mockImplementation(async (_collection, condition) =>
            'refreshHash' in condition ? [revokedSession] : [])
        getDoc.mockImplementation(async (collection) =>
            collection === TEST_COLLECTIONS.clients
                ? { _id: 'dev-1', status: 'active' }
                : { graceConsumedAt: Date.now() })
        // 首次宽限期占位成功，第二次重放占位失败；上限复核使用默认返回值 1
        let isGraceClaimed = false
        updateWhere.mockImplementation(async (_collection, condition) => {
            if ('graceConsumedAt' in condition) {
                const claimed = !isGraceClaimed
                isGraceClaimed = true
                return claimed ? 1 : 0
            }
            return 1
        })

        const first = await lifecycle.refreshSession('refresh-token', 'ua')
        expect(first.refreshToken).toHaveLength(64)
        // 条件占位只针对宽限期旧会话
        expect(updateWhere).toHaveBeenCalledWith(
            TEST_COLLECTIONS.sessions,
            { _id: 'session-1', status: 'revoked', graceConsumedAt: null },
            expect.objectContaining({ graceConsumedAt: expect.any(Number) }),
        )

        await expect(lifecycle.refreshSession('refresh-token', 'ua')).rejects.toThrow('请稍后重试')
        expect(updateWhere).not.toHaveBeenCalledWith(
            TEST_COLLECTIONS.sessions,
            { clientId: 'dev-1', status: 'active' },
            expect.anything(),
        )
    })

    it('超出宽限期的旧令牌重用吊销该设备全部会话', async () => {
        getDoc.mockResolvedValueOnce({ _id: 'dev-1', status: 'active' })
        queryDocs.mockResolvedValueOnce([{
            ...activeSession(),
            status: 'revoked',
            rotatedAt: Date.now() - 120_000,
        }])

        await expect(lifecycle.refreshSession('refresh-token', 'ua')).rejects.toThrow('疑似泄露')
        expect(updateWhere).toHaveBeenCalledWith(
            TEST_COLLECTIONS.sessions,
            { clientId: 'dev-1', status: 'active' },
            { status: 'revoked', expireAt: expect.any(Number) },
        )
    })

    it('设备被停用时拒绝续期且不写新会话', async () => {
        queryDocs.mockResolvedValueOnce([activeSession()])
        getDoc.mockImplementation(async (collection) =>
            collection === TEST_COLLECTIONS.clients ? { _id: 'dev-1', status: 'disabled' } : null)

        await expect(lifecycle.refreshSession('refresh-token', 'ua')).rejects.toThrow('已被停用')
        expect(setDoc).not.toHaveBeenCalled()
    })

    it('并发轮换失败且旧会话已进入宽限期时只要求重试，不吊销全部会话', async () => {
        queryDocs.mockResolvedValueOnce([activeSession()])
        // CAS 撤销旧会话失败
        updateWhere.mockResolvedValueOnce(0)
        // 第一次读档案，第二次回读旧会话：已被对方推进到宽限期
        getDoc.mockResolvedValueOnce({ _id: 'dev-1', status: 'active' })
        getDoc.mockResolvedValueOnce({
            _id: 'session-1',
            status: 'revoked',
            rotatedAt: Date.now() - 500,
        })

        await expect(lifecycle.refreshSession('refresh-token', 'ua')).rejects.toThrow('请稍后重试')
        expect(updateDoc).toHaveBeenCalledWith(TEST_COLLECTIONS.sessions, expect.any(String), {
            status: 'revoked',
            expireAt: expect.any(Number),
        })
        // 没有触发 revokeAllSessions（其条件为 clientId + status active）
        expect(updateWhere).not.toHaveBeenCalledWith(
            TEST_COLLECTIONS.sessions,
            { clientId: 'dev-1', status: 'active' },
            { status: 'revoked', expireAt: expect.any(Number) },
        )
    })

    it('并发轮换失败且旧会话超宽限期时按泄露吊销全部会话', async () => {
        queryDocs.mockResolvedValueOnce([activeSession()])
        updateWhere.mockResolvedValueOnce(0)
        getDoc.mockResolvedValueOnce({ _id: 'dev-1', status: 'active' })
        getDoc.mockResolvedValueOnce({
            _id: 'session-1',
            status: 'revoked',
            rotatedAt: Date.now() - 120_000,
        })

        await expect(lifecycle.refreshSession('refresh-token', 'ua')).rejects.toThrow('全部会话已吊销')
        expect(getDoc).toHaveBeenCalledWith(TEST_COLLECTIONS.sessions, 'session-1')
    })
})

describe('pairDevice', () => {
    it('设备名剔除控制字符后落库', async () => {
        getDoc.mockResolvedValueOnce({ group: 'home', expiresAt: Date.now() + 60_000 })
        updateWhereGt.mockResolvedValueOnce(1)
        insertDoc.mockResolvedValueOnce(true)

        await lifecycle.pairDevice('ABCD2345', '  客厅\r\nX  ')

        const clientDoc = insertDoc.mock.calls[0]?.[2]
        expect(clientDoc).toMatchObject({ deviceName: '客厅  X' })
    })

    it('设备名清洗后为空时拒绝，且不消耗配对码', async () => {
        await expect(lifecycle.pairDevice('ABCD2345', '  \r\n  ')).rejects.toThrow('设备名')
        expect(updateWhere).not.toHaveBeenCalled()
    })
})
