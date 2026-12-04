/**
 * 统一云函数存储适配：为配对码、设备档案、会话、nonce 与用量快照提供唯一数据库访问面。
 * 复用约定：数据库实例来自 cloudbase/sdk，客户端档案缓存来自 middleware，动作签名与共享域一致。
 * 关键约束：环境变量只在 lib/config.ts 读取；文档不存在返回 null，连接失败上抛由入口归一；
 * 用量快照集合名是对外缓存契约，变更须同步前端轮询口径。
 */
import { getConfig } from './config'
import { CLOUDBASE_COLLECTIONS } from './constants'
import type { CloudbaseFunctionConfig } from './config'
import { DEFAULT_DAILY_QUOTA, type CacheReadResult, type ClientRecord, type DeviceAuthStore, type QueryOptions } from '../../../packages/device-auth/src'
import { createTtlCache, isRecord } from '../../../packages/runtime/src/middleware'
import { CloudBaseApp, DatabaseService } from '../../../sdk'

/** 用量快照集合：对外缓存契约，复用本函数常量 */
export const USAGE_CACHE_COLLECTION = CLOUDBASE_COLLECTIONS.usage

/** 平台所需集合：与本函数集合常量同源 */
export const PLATFORM_COLLECTIONS = Object.values(CLOUDBASE_COLLECTIONS)

/** 判断集合已存在：重复初始化的正常分支，SDK 对此抛 Table exist */
function isTableExistsError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : ''
    return /table\s+exist|already\s+exist|已存在/iu.test(message)
}

/** 判断集合不存在：首次访问尚未创建的集合时 SDK 抛 Db or Table not exist */
function isCollectionMissingError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : ''
    return /db or table not exist|collection.*not exist|table not exist/iu.test(message)
}

/** 确保平台集合存在：新环境建齐，重复调用跳过已存在集合 */
export async function ensureCollections(config: CloudbaseFunctionConfig): Promise<readonly string[]> {
    const service = getService(config)
    for (const name of PLATFORM_COLLECTIONS) {
        try {
            await service.createCollection(name)
        } catch (error) {
            if (!isTableExistsError(error)) throw error
        }
    }
    return PLATFORM_COLLECTIONS
}

/** 客户端档案缓存 60 秒 */
const CLIENT_CACHE_TTL_MS = 60_000

/** 文档服务单例 */
let databaseService: DatabaseService | null = null

/** 取数据库服务：凭据由统一配置注入 */
function getService(config: CloudbaseFunctionConfig): DatabaseService {
    if (databaseService !== null) return databaseService
    const app = CloudBaseApp.getInstance({
        env: config.envId,
        ...(config.region === null ? {} : { region: config.region }),
        ...(config.apiKey === null ? {} : { accessKey: config.apiKey }),
    })
    databaseService = new DatabaseService(app)
    return databaseService
}

/** 仅供测试重置数据库句柄 */
export function resetDatabaseHandle(): void {
    databaseService = null
}

/** 判断主键冲突 */
function isDuplicateKeyError(error: unknown): boolean {
    const message = error instanceof Error ? `${error.name} ${error.message}`.toUpperCase() : ''
    return message.includes('DUPLICATE') || message.includes('ALREADY') || message.includes('PRIMARY KEY')
}

/** 判断文档不存在 */
function isNotFoundError(error: unknown): boolean {
    const message = error instanceof Error ? `${error.name} ${error.message}`.toUpperCase() : ''
    return message.includes('NOT FOUND') || message.includes('NOT_FOUND') || message.includes('DOCUMENT_NOT_EXIST')
}

/** 读取非负有限数：非法值回退默认值，避免 NaN/负数进入限流与配额计算 */
function readNonNegative(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/** 收窄客户端档案 */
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
    const dailyQuota = isRecord(raw['dailyQuota']) ? raw['dailyQuota'] : {}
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
        // 缺失配额字段按标准额度补齐：历史档案没有该字段，若补 0 会被配额闸门判为「禁止」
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

/** 设备鉴权存储：在共享域适配器之上补充删除原语与配额判限、回滚所需的原子自增与自减 */
export interface CloudbaseStore extends DeviceAuthStore {
    readonly removeDoc: (collection: string, id: string) => Promise<number>
    /** 原子自增：文档不存在时先按 initial 建初值 */
    readonly incDoc: (
        collection: string,
        id: string,
        field: string,
        delta: number,
        initial: Record<string, unknown>,
    ) => Promise<void>
    /** 条件自增判限：命中返回 1，超限返回 0 */
    readonly incWhereLessThan: (
        collection: string,
        id: string,
        field: string,
        delta: number,
        limit: number,
    ) => Promise<number>
    /** 条件自减：仅当 field > lower 时减 delta，文档不存在时不创建，返回受影响行数 */
    readonly incWhereGt: (
        collection: string,
        id: string,
        field: string,
        delta: number,
        lower: number,
    ) => Promise<number>
    /** 条件更新：仅当 field < value 时写入 patch，返回受影响行数 */
    readonly updateDocWhereLt: (
        collection: string,
        id: string,
        field: string,
        value: number,
        patch: Record<string, unknown>,
    ) => Promise<number>
    /** 条件删除：删除 field < value 的文档，返回删除数 */
    readonly removeWhereLt: (collection: string, field: string, value: number) => Promise<number>
    /** 数组原子追加：仅当 field 当前值等于 expected 时追加，返回受影响行数 */
    readonly appendWhereArray: (
        collection: string,
        id: string,
        field: string,
        expected: readonly unknown[],
        values: readonly unknown[],
    ) => Promise<number>
    /** 条件更新：仅当 field > value 时写入 patch，返回受影响行数 */
    readonly updateWhereGt: (
        collection: string,
        id: string,
        field: string,
        value: number,
        patch: Record<string, unknown>,
        extra?: Record<string, unknown>,
    ) => Promise<number>
}

/** 构造统一存储适配器 */
export function createStore(config: CloudbaseFunctionConfig): CloudbaseStore {
    const clientCache = createTtlCache<ClientRecord>(CLIENT_CACHE_TTL_MS)
    const service = (): DatabaseService => getService(config)

    /** 创建单个集合，已存在时跳过 */
    async function ensureCollection(name: string): Promise<void> {
        try {
            await service().createCollection(name)
        } catch (error) {
            if (!isTableExistsError(error)) throw error
        }
    }

    /** 访问集合时若尚未创建，先创建再重试一次 */
    async function withCollection<T>(name: string, run: () => Promise<T>): Promise<T> {
        try {
            return await run()
        } catch (error) {
            if (!isCollectionMissingError(error)) throw error
            await ensureCollection(name)
            return run()
        }
    }

    async function getDoc(collection: string, id: string): Promise<Record<string, unknown> | null> {
        try {
            const result = await withCollection(collection, () => service().collection(collection).doc(id).get())
            return result.data[0] ?? null
        } catch (error) {
            if (isNotFoundError(error)) return null
            throw error
        }
    }

    async function queryDocs(collection: string, condition: Record<string, unknown>, options: QueryOptions): Promise<Record<string, unknown>[]> {
        return withCollection(collection, async () => {
            let query = service().collection(collection).where(condition)
            if (options.orderByField !== undefined) query = query.orderBy(options.orderByField, options.orderDirection ?? 'desc')
            if (options.skip !== undefined) query = query.skip(options.skip)
            const page = await query.limit(options.limit).get()
            return page.data
        })
    }

    async function countDocs(collection: string, condition: Record<string, unknown>): Promise<number> {
        return withCollection(collection, async () => {
            const result = await service().collection(collection).where(condition).count()
            return result.total
        })
    }

    async function countGroupedDocs(
        collection: string,
        condition: Record<string, unknown>,
        field: string,
    ): Promise<Record<string, number>> {
        const rows = await withCollection(collection, () => service().collection(collection)
            .aggregate()
            .match(condition)
            .group({ _id: `$${field}`, count: { $sum: 1 } })
            .end())
        const result: Record<string, number> = {}
        const data = Array.isArray(rows.data) ? rows.data : []
        for (const row of data) {
            if (!isRecord(row)) continue
            const key = row['_id']
            const count = row['count']
            if (typeof key === 'string' && typeof count === 'number' && Number.isFinite(count)) {
                result[key] = count
            }
        }
        return result
    }

    async function setDoc(collection: string, id: string, data: Record<string, unknown>): Promise<void> {
        await withCollection(collection, () => service().collection(collection).doc(id).set(data))
    }

    async function insertDoc(collection: string, id: string, data: Record<string, unknown>): Promise<boolean> {
        try {
            await withCollection(collection, () => service().collection(collection).add({ ...data, _id: id }))
            return true
        } catch (error) {
            if (isDuplicateKeyError(error)) return false
            throw error
        }
    }

    async function updateDoc(collection: string, id: string, patch: Record<string, unknown>): Promise<number> {
        const result = await withCollection(collection, () => service().collection(collection).doc(id).update({ $set: patch }))
        return result.updated
    }

    async function updateWhere(collection: string, condition: Record<string, unknown>, patch: Record<string, unknown>): Promise<number> {
        const result = await withCollection(collection, () => service().collection(collection).where(condition).update({ $set: patch }))
        return result.updated
    }

    async function removeDoc(collection: string, id: string): Promise<number> {
        const result = await withCollection(collection, () => service().collection(collection).doc(id).remove())
        return result.deleted
    }

    /**
     * 原子自增：文档不存在时先按 initial 建初值再自增，避免并发下首次自增丢字段。
     * insertDoc 对已存在的文档返回 false，属正常分支。
     */
    async function incDoc(
        collection: string,
        id: string,
        field: string,
        delta: number,
        initial: Record<string, unknown>,
    ): Promise<void> {
        await insertDoc(collection, id, { ...initial, [field]: 0 })
        await withCollection(collection, () => service().collection(collection).doc(id).update({
            [field]: service().fieldUpdate('inc', delta),
        }))
    }

    /**
     * 条件自增：仅当 field + delta 不超过 limit 时自增，返回受影响行数。
     * 判限与自增在同一条 where.update 里完成，避免「先读后写」的并发超发。
     */
    async function incWhereLessThan(
        collection: string,
        id: string,
        field: string,
        delta: number,
        limit: number,
    ): Promise<number> {
        const result = await withCollection(collection, () => service().collection(collection)
            .where({ _id: id, [field]: service().compare('lt', limit) })
            .update({ [field]: service().fieldUpdate('inc', delta) }))
        return result.updated
    }

    /**
     * 条件自减：仅当 field > lower 时自增，文档不存在或计数不足时不创建也不改动。
     * 用于配额回滚——避免 TTL 边界重建文档后减出负计数。
     */
    async function incWhereGt(
        collection: string,
        id: string,
        field: string,
        delta: number,
        lower: number,
    ): Promise<number> {
        const result = await withCollection(collection, () => service().collection(collection)
            .where({ _id: id, [field]: service().compare('gt', lower) })
            .update({ [field]: service().fieldUpdate('inc', delta) }))
        return result.updated
    }

    /**
     * 条件更新：仅当 field < value 时写入 patch。
     * 用于失败锁定的跨窗口重置——只重置已过期窗口，未过期窗口的计数保持不变。
     */
    async function updateDocWhereLt(
        collection: string,
        id: string,
        field: string,
        value: number,
        patch: Record<string, unknown>,
    ): Promise<number> {
        const result = await withCollection(collection, () => service().collection(collection)
            .where({ _id: id, [field]: service().compare('lt', value) })
            .update({ $set: patch }))
        return result.updated
    }

    /** 条件删除：按 field < value 批量删除，供过期治理文档清理使用 */
    async function removeWhereLt(collection: string, field: string, value: number): Promise<number> {
        const result = await withCollection(collection, () => service().collection(collection)
            .where({ [field]: service().compare('lt', value) })
            .remove())
        return result.deleted
    }

    async function appendWhereArray(
        collection: string,
        id: string,
        field: string,
        expected: readonly unknown[],
        values: readonly unknown[],
    ): Promise<number> {
        const result = await withCollection(collection, () => service().collection(collection)
            .where({ _id: id, [field]: expected })
            .update({ [field]: service().fieldUpdate('push', { each: [...values] }) }))
        return result.updated
    }

    async function updateWhereGt(
        collection: string,
        id: string,
        field: string,
        value: number,
        patch: Record<string, unknown>,
        extra: Record<string, unknown> = {},
    ): Promise<number> {
        const result = await withCollection(collection, () => service().collection(collection)
            .where({ _id: id, [field]: service().compare('gt', value), ...extra })
            .update({ $set: patch }))
        return result.updated
    }

    async function getClient(clientId: string): Promise<CacheReadResult<ClientRecord>> {
        const cached = clientCache.read(clientId)
        if (cached.fresh !== null) return { record: cached.fresh, isDegraded: false }
        try {
            const raw = await getDoc(CLOUDBASE_COLLECTIONS.clients, clientId)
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
        getDoc,
        queryDocs,
        countDocs,
        countGroupedDocs,
        setDoc,
        insertDoc,
        updateDoc,
        updateWhere,
        removeDoc,
        incDoc,
        incWhereLessThan,
        incWhereGt,
        updateDocWhereLt,
        removeWhereLt,
        appendWhereArray,
        updateWhereGt,
        getClient,
        invalidateClientCache: (clientId: string): void => clientCache.invalidate(clientId),
    }
}

/** 进程内共享存储实例：档案缓存与数据库句柄共用，避免各处新建导致缓存各自失效 */
let sharedStore: CloudbaseStore | null = null

/** 取得共享存储实例（首次调用时按当前配置构造） */
export function getStore(): CloudbaseStore {
    if (sharedStore === null) {
        sharedStore = createStore(getConfig())
    }
    return sharedStore
}

/** 仅供测试重置共享实例 */
export function resetStoreForTest(): void {
    sharedStore = null
}
