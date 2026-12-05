/**
 * 公众号函数设备鉴权存储适配：把 wechat 已有的数据库访问能力包装成共享设备鉴权域所需的只读 Store。
 * 复用约定：集合名取 runtime 的 SHARED_COLLECTIONS，与 cloudbase 函数完全同源；客户端档案带 60 秒缓存，
 * 回源失败时用过期缓存并标记降级，与平台侧口径一致。
 * 关键约束：本适配只实现会话校验实际用到的方法；写操作（nonce、touchSession）委托 wechat 基础 store，
 * 不持有任何令牌、密钥或客户端私密字段，故障只上抛由入口归一。
 */
import { getStore } from './store'
import type { CacheReadResult, ClientRecord, DeviceAuthStore, LockoutStore } from '../../../packages/device-auth/src'
import { DEFAULT_DAILY_QUOTA } from '../../../packages/device-auth/src'
import { createTtlCache } from '../../../packages/runtime/src/middleware'
import { SHARED_COLLECTIONS } from '../../../packages/runtime/src/shared/collections'

const CLIENT_CACHE_TTL_MS = 60_000

/** 读取非负有限数：非法值用默认额度，避免脏数据进限流闸门 */
function readNonNegative(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/** 收窄设备档案：缺字段的脏记录按不可用处理，不把明文带出本层 */
function toClientRecord(raw: Record<string, unknown>): ClientRecord | null {
    const id = raw['_id']
    const secretCipher = raw['secretCipher']
    const actions = raw['actions']
    const accounts = raw['accounts']
    const status = raw['status']
    const role = raw['role']
    if (
        typeof id !== 'string' ||
        typeof secretCipher !== 'string' ||
        !Array.isArray(actions) ||
        !actions.every((item) => typeof item === 'string') ||
        !Array.isArray(accounts) ||
        !accounts.every((item) => typeof item === 'string') ||
        (status !== 'active' && status !== 'disabled') ||
        (role !== 'owner' && role !== 'member')
    ) {
        return null
    }
    const dailyQuota = typeof raw['dailyQuota'] === 'object' && raw['dailyQuota'] !== null
        ? raw['dailyQuota'] as Record<string, unknown>
        : {}
    return {
        _id: id,
        deviceId: typeof raw['deviceId'] === 'string' ? raw['deviceId'] : id,
        group: typeof raw['group'] === 'string' ? raw['group'] : 'home',
        role,
        deviceName: typeof raw['deviceName'] === 'string' ? raw['deviceName'] : id,
        status,
        secretCipher,
        secretCipherNext: typeof raw['secretCipherNext'] === 'string' ? raw['secretCipherNext'] : null,
        actions,
        accounts,
        qps: readNonNegative(raw['qps'], 5),
        burst: readNonNegative(raw['burst'], 10),
        dailyQuota: {
            read: readNonNegative(dailyQuota['read'], DEFAULT_DAILY_QUOTA.read),
            write: readNonNegative(dailyQuota['write'], DEFAULT_DAILY_QUOTA.write),
            upload: readNonNegative(dailyQuota['upload'], DEFAULT_DAILY_QUOTA.upload),
            publish: readNonNegative(dailyQuota['publish'], DEFAULT_DAILY_QUOTA.publish),
        },
        createdAt: typeof raw['createdAt'] === 'number' ? raw['createdAt'] : 0,
        lastSeenAt: typeof raw['lastSeenAt'] === 'number' ? raw['lastSeenAt'] : null,
    }
}

/** 客户端档案缓存：60 秒新鲜期 + 过期兜底，命中失败时不放行未缓存的客户端 */
const clientCache = createTtlCache<ClientRecord | null>(CLIENT_CACHE_TTL_MS, { maxEntries: 512 })

/** 构造设备鉴权 Store：基础读写复用 wechat store，设备档案与集合常量按共享契约收口 */
export function createDeviceAuthStore(): DeviceAuthStore {
    const store = getStore()

    async function getClient(clientId: string): Promise<CacheReadResult<ClientRecord>> {
        const cached = clientCache.read(clientId)
        if (cached.fresh !== null) return { record: cached.fresh, isDegraded: false }
        try {
            const raw = await store.getDoc(SHARED_COLLECTIONS.clients, clientId)
            const record = raw === null ? null : toClientRecord(raw)
            if (record === null) {
                clientCache.invalidate(clientId)
                return { record: null, isDegraded: false }
            }
            clientCache.set(clientId, record)
            return { record, isDegraded: false }
        } catch {
            if (cached.stale !== null) return { record: cached.stale, isDegraded: true }
            throw new Error('读取设备档案失败')
        }
    }

    return {
        getDoc: store.getDoc,
        queryDocs: (collection, condition, options) => store.queryDocs(collection, condition, options),
        countDocs: store.countDocs,
        countGroupedDocs: () => Promise.resolve({}),
        appendWhereArray: () => Promise.resolve(0),
        updateWhereGt: () => Promise.resolve(0),
        setDoc: store.setDoc,
        insertDoc: store.insertDoc,
        updateDoc: store.updateDoc,
        updateWhere: store.updateWhere,
        getClient,
        invalidateClientCache: (clientId): void => clientCache.invalidate(clientId),
    }
}

/** 失败锁定存储：复用 wechat 集合访问能力，锁集合沿用平台统一命名 */
export function createDeviceAuthLockoutStore(): LockoutStore {
    const store = getStore()
    const collection = 'cb_lockouts'
    return {
        get: (id) => store.getDoc(collection, id),
        insert: (id, value) => store.insertDoc(collection, id, value),
        incWhereLessThan: (id, field, delta, limit) => store.incWhereLessThan(collection, id, field, delta, limit, {}),
        updateWhereLt: (id, field, value, patch) => store.updateWhereLt(collection, id, field, value, patch),
        update: (id, patch) => store.updateDoc(collection, id, patch),
        remove: (id) => store.removeDoc(collection, id),
    }
}
