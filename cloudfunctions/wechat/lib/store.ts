/**
 * 公众号函数存储适配：账号、令牌、规则、事件与审计的唯一数据库访问面。
 * 复用约定：数据库实例来自 sdk 的 CloudBaseApp 与 DatabaseService，访问集合时自动建表；
 * 条件更新与条件自增用于令牌锁、限流窗口与过期治理，禁止先读后写的并发假设。
 * 关键约束：环境变量只在 lib/config.ts 读取；文档不存在返回 null，连接失败上抛由入口归一；
 * 集合名统一取自 constants，业务模块不得自行拼接字符串。
 */
import { getConfig } from './config'
import { WECHAT_COLLECTIONS } from './constants'
import { CloudBaseApp, DatabaseService } from '../../../sdk'

/** 查询选项：排序与偏移分页 */
export interface QueryOptions {
    readonly orderByField?: string
    readonly orderDirection?: 'asc' | 'desc'
    readonly skip?: number
    readonly limit: number
}

/** 存储适配器：只暴露公众号域实际使用的方法 */
export interface WechatStore {
    readonly getDoc: (collection: string, id: string) => Promise<Record<string, unknown> | null>
    readonly queryDocs: (collection: string, condition: Record<string, unknown>, options: QueryOptions) => Promise<Record<string, unknown>[]>
    readonly countDocs: (collection: string, condition: Record<string, unknown>) => Promise<number>
    readonly setDoc: (collection: string, id: string, data: Record<string, unknown>) => Promise<void>
    readonly insertDoc: (collection: string, id: string, data: Record<string, unknown>) => Promise<boolean>
    readonly updateDoc: (collection: string, id: string, patch: Record<string, unknown>) => Promise<number>
    readonly updateWhere: (collection: string, condition: Record<string, unknown>, patch: Record<string, unknown>) => Promise<number>
    readonly removeDoc: (collection: string, id: string) => Promise<number>
    /** 条件更新：仅当 field < value 时写入，用于 CAS 抢锁与跨窗口重置 */
    readonly updateWhereLt: (collection: string, id: string, field: string, value: number, patch: Record<string, unknown>) => Promise<number>
    /** 条件自增：文档不存在时按 initial 建零值文档，再判限自增 */
    readonly incWhereLessThan: (
        collection: string,
        id: string,
        field: string,
        delta: number,
        limit: number,
        initial: Record<string, unknown>,
    ) => Promise<number>
    /** 条件删除：清理 expireAt 已过期的文档 */
    readonly removeWhereLt: (collection: string, field: string, value: number) => Promise<number>
    readonly ensureCollections: () => Promise<readonly string[]>
}

/** 判断集合已存在：重复初始化属正常分支 */
function isTableExistsError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : ''
    return /table\s+exist|already\s+exist|已存在/iu.test(message)
}

/** 判断集合不存在：首次访问尚未创建的集合时 SDK 抛 Db or Table not exist */
function isCollectionMissingError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : ''
    return /db or table not exist|collection.*not exist|table not exist/iu.test(message)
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

/** 文档服务单例 */
let databaseService: DatabaseService | null = null

/** 取数据库服务：凭据由统一配置注入 */
function getService(): DatabaseService {
    if (databaseService !== null) return databaseService
    const config = getConfig()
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

/** 构造存储适配器 */
export function createStore(): WechatStore {
    const service = (): DatabaseService => getService()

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

    async function queryDocs(
        collection: string,
        condition: Record<string, unknown>,
        options: QueryOptions,
    ): Promise<Record<string, unknown>[]> {
        return withCollection(collection, async () => {
            let query = service().collection(collection).where(condition)
            if (options.orderByField !== undefined) {
                query = query.orderBy(options.orderByField, options.orderDirection ?? 'desc')
            }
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

    async function updateWhere(
        collection: string,
        condition: Record<string, unknown>,
        patch: Record<string, unknown>,
    ): Promise<number> {
        const result = await withCollection(collection, () => service().collection(collection).where(condition).update({ $set: patch }))
        return result.updated
    }

    async function removeDoc(collection: string, id: string): Promise<number> {
        const result = await withCollection(collection, () => service().collection(collection).doc(id).remove())
        return result.deleted
    }

    /** 条件更新：仅当 field < value 时写入，返回受影响行数 */
    async function updateWhereLt(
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

    /**
     * 条件自增：文档不存在时先按 initial 建零值文档再自增，避免并发首次自增丢字段。
     * insertDoc 对已存在文档返回 false，属正常分支。
     */
    async function incWhereLessThan(
        collection: string,
        id: string,
        field: string,
        delta: number,
        limit: number,
        initial: Record<string, unknown>,
    ): Promise<number> {
        await insertDoc(collection, id, { ...initial, [field]: 0 })
        const result = await withCollection(collection, () => service().collection(collection)
            .where({ _id: id, [field]: service().compare('lt', limit) })
            .update({ [field]: service().fieldUpdate('inc', delta) }))
        return result.updated
    }

    /** 条件删除：按 field < value 批量删除，供过期治理使用 */
    async function removeWhereLt(collection: string, field: string, value: number): Promise<number> {
        const result = await withCollection(collection, () => service().collection(collection)
            .where({ [field]: service().compare('lt', value) })
            .remove())
        return result.deleted
    }

    /** 建齐本函数所需集合：新环境初始化时调用，重复调用跳过已存在项 */
    async function ensureCollections(): Promise<readonly string[]> {
        const names = Object.values(WECHAT_COLLECTIONS)
        for (const name of names) {
            await ensureCollection(name)
        }
        return names
    }

    return {
        getDoc,
        queryDocs,
        countDocs,
        setDoc,
        insertDoc,
        updateDoc,
        updateWhere,
        removeDoc,
        updateWhereLt,
        incWhereLessThan,
        removeWhereLt,
        ensureCollections,
    }
}

/** 进程内共享存储实例：避免各处新建导致缓存与句柄各失效 */
let sharedStore: WechatStore | null = null

/** 取得共享存储实例 */
export function getStore(): WechatStore {
    if (sharedStore === null) {
        sharedStore = createStore()
    }
    return sharedStore
}

/** 仅供测试重置共享实例 */
export function resetStoreForTest(): void {
    sharedStore = null
}
