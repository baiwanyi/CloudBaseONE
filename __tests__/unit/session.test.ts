/**
 * 会话停用单元测试：设备停用后档案缓存必须立即失效。
 * 复用约定：直接构造独立 device-auth 域的生命周期服务，用 vi.fn 注入 store 验证写库顺序与缓存失效时机。
 * 关键约束：档案缓存 60 秒 TTL 不能拖慢停用生效；即使吊销会话中途失败，缓存也必须已经失效。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createDeviceAuthLifecycle, type DeviceAuthStore } from '../../packages/device-auth/src'

const queryDocs = vi.fn()
const updateDoc = vi.fn()
const updateWhere = vi.fn()
const invalidateClientCache = vi.fn()

const store: DeviceAuthStore = {
    getDoc: vi.fn(),
    queryDocs,
    setDoc: vi.fn(),
    insertDoc: vi.fn(),
    updateDoc,
    updateWhere,
    getClient: vi.fn(),
    invalidateClientCache,
}

const TEST_COLLECTIONS = {
    clients: 'test_clients',
    pairings: 'test_pairings',
    sessions: 'test_sessions',
    nonces: 'test_nonces',
} as const
const lifecycle = createDeviceAuthLifecycle(
    { masterKeys: [Buffer.alloc(32, 7)], signatureWindowSeconds: 300, collections: TEST_COLLECTIONS },
    store,
)

beforeEach(() => {
    vi.clearAllMocks()
})

describe('disableClient', () => {
    it('先写 disabled，再失效缓存，最后批量吊销全部会话', async () => {
        await lifecycle.disableClient('dev-1')

        expect(updateDoc).toHaveBeenNthCalledWith(1, TEST_COLLECTIONS.clients, 'dev-1', { status: 'disabled' })
        expect(invalidateClientCache).toHaveBeenCalledWith('dev-1')
        expect(updateWhere).toHaveBeenCalledWith(
            TEST_COLLECTIONS.sessions,
            { clientId: 'dev-1', status: 'active' },
            { status: 'revoked' },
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
            { status: 'revoked' },
        )
        expect(updateDoc).toHaveBeenCalledTimes(1)
    })
})
