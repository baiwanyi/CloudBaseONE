/**
 * CloudBase NoSQL 数据库服务：集合/文档/查询/聚合与操作符工厂。
 * 复用约定：database() 实例由 CloudBaseApp 统一提供，查询结果经守卫归一为稳定 DTO。
 * 关键约束：所有写操作不自动重试（避免重复写）；参数经 guard 校验；实时监听返回可关闭句柄。
 */
import {
    sanitizeLimit,
    sanitizeSkip,
    validateCollectionName,
    validateDocId,
    validateFilter,
    validateOrderBy,
} from './guard'
import { createRealtimeListener } from './listener'
import type { CloudBaseApp } from '../../core'
import type {
    AddResult,
    CountResult,
    GetResult,
    OrderByDirection,
    QueryCondition,
    RemoveResult,
    RealtimeListener,
    RealtimeWatchOptions,
    SetResult,
    UpdateResult,
} from '../../types'
import {
    CloudBaseSdkError,
    invokeMethod,
    isFunction,
    isRecord,
    readDataArray,
    readNumber,
    readString,
    withRetry,
} from '../../core'

/** 底层链式对象统一以记录形态持有，经动态调用适配 SDK 类型声明差异 */
type Chain = Record<string, unknown>

/** 将未知值收窄为链式对象 */
function toChain(value: unknown, label: string): Chain {
    if (!isRecord(value)) {
        throw new CloudBaseSdkError(`DB_INVALID_${label}`, 'database', `${label} 返回结构无效`)
    }
    return value
}

/** 在链式对象上调用指定方法 */
function call(chain: Chain, method: string, ...args: unknown[]): unknown {
    return invokeMethod(chain, method, args, { code: 'DB_METHOD_NOT_SUPPORTED', category: 'database' })
}

/** 归一化 add 结果 */
function toAddResult(raw: unknown, isBatch: boolean): AddResult {
    if (isBatch) {
        const ids: string[] = []
        if (isRecord(raw) && Array.isArray(raw['ids'])) {
            for (const item of raw['ids']) {
                if (typeof item === 'string') ids.push(item)
            }
        }
        return { ids }
    }
    // 官方 Web SDK 把新文档 ID 放在顶层 `_id`（不是 `id`）；这里兼容两种形状，
    // 避免调用方拿到 undefined 后再去猜别的字段名
    return { id: readString(raw, '_id') ?? readString(raw, 'id') }
}

/** 查询构建器：封装 where/orderBy/limit/skip/field 链式调用 */
export class QueryBuilder {
    private readonly chain: Chain

    constructor(chain: Chain) {
        this.chain = chain
    }

    /** 追加过滤条件 */
    where(condition: QueryCondition): QueryBuilder {
        validateFilter(condition)
        return new QueryBuilder(toChain(call(this.chain, 'where', condition), 'where'))
    }

    /** 指定排序字段与方向 */
    orderBy(field: string, direction: OrderByDirection = 'asc'): QueryBuilder {
        validateOrderBy(field)
        return new QueryBuilder(toChain(call(this.chain, 'orderBy', field, direction), 'orderBy'))
    }

    /** 限制返回条数（钳制到 0~1000） */
    limit(value: number): QueryBuilder {
        return new QueryBuilder(toChain(call(this.chain, 'limit', sanitizeLimit(value)), 'limit'))
    }

    /** 跳过指定条数（钳制到 0~10000） */
    skip(value: number): QueryBuilder {
        return new QueryBuilder(toChain(call(this.chain, 'skip', sanitizeSkip(value)), 'skip'))
    }

    /** 指定返回字段 */
    field(fields: Record<string, unknown>): QueryBuilder {
        return new QueryBuilder(toChain(call(this.chain, 'field', fields), 'field'))
    }

    /** 执行查询 */
    async get(): Promise<GetResult> {
        const raw: unknown = await withRetry(() => Promise.resolve(call(this.chain, 'get')))
        return { data: readDataArray(raw) }
    }

    /** 条件更新：返回受影响条数（不重试） */
    async update(data: Record<string, unknown>): Promise<UpdateResult> {
        const raw: unknown = await call(this.chain, 'update', data)
        return { updated: readNumber(raw, 'updated') ?? 0 }
    }

    /** 条件删除：返回删除条数（不重试） */
    async remove(): Promise<RemoveResult> {
        const raw: unknown = await call(this.chain, 'remove')
        return { deleted: readNumber(raw, 'deleted') ?? 0 }
    }

    /** 统计匹配文档数 */
    async count(): Promise<CountResult> {
        const raw: unknown = await withRetry(() => Promise.resolve(call(this.chain, 'count')))
        return { total: readNumber(raw, 'total') ?? 0 }
    }

    /** 实时监听数据变化 */
    watch<T = Record<string, unknown>>(options: RealtimeWatchOptions<T>): RealtimeListener {
        return createRealtimeListener(this.chain, options)
    }

    /** 获取聚合管道（返回底层对象，保持官方语义） */
    aggregate(): unknown {
        return call(this.chain, 'aggregate')
    }
}

/** 集合引用：封装文档级 CRUD 与集合级查询 */
export class CollectionHandle {
    private readonly chain: Chain

    constructor(chain: Chain) {
        this.chain = chain
    }

    /** 取文档引用 */
    doc(id: string): DocumentHandle {
        validateDocId(id)
        return new DocumentHandle(toChain(call(this.chain, 'doc', id), 'doc'))
    }

    /** 新增单条文档 */
    async add(data: Record<string, unknown>): Promise<AddResult> {
        const raw: unknown = await call(this.chain, 'add', data)
        return toAddResult(raw, false)
    }

    /** 批量新增文档 */
    async addAll(docs: Array<Record<string, unknown>>): Promise<AddResult> {
        const raw: unknown = await call(this.chain, 'add', docs)
        return toAddResult(raw, true)
    }

    /** 创建查询（空条件） */
    where(condition: QueryCondition = {}): QueryBuilder {
        validateFilter(condition)
        return new QueryBuilder(toChain(call(this.chain, 'where', condition), 'where'))
    }

    /** 查询全部（默认 limit 20） */
    async get(): Promise<GetResult> {
        return this.where().get()
    }

    /** 统计集合文档数 */
    async count(): Promise<CountResult> {
        const raw: unknown = await withRetry(() => Promise.resolve(call(this.chain, 'count')))
        return { total: readNumber(raw, 'total') ?? 0 }
    }

    /** 获取聚合管道构建器（返回底层对象，保持官方语义） */
    aggregate(): unknown {
        return call(this.chain, 'aggregate')
    }
}

/** 文档引用：封装单文档读写 */
export class DocumentHandle {
    private readonly chain: Chain

    constructor(chain: Chain) {
        this.chain = chain
    }

    /** 读取文档，不存在返回空数组（与官方语义一致） */
    async get(): Promise<GetResult> {
        const raw: unknown = await withRetry(() => Promise.resolve(call(this.chain, 'get')))
        return { data: readDataArray(raw) }
    }

    /** 覆盖写入（不存在则创建） */
    async set(data: Record<string, unknown>): Promise<SetResult> {
        const raw: unknown = await call(this.chain, 'set', data)
        return { updated: readNumber(raw, 'updated') ?? 0, created: readNumber(raw, 'created') }
    }

    /** 局部更新 */
    async update(data: Record<string, unknown>): Promise<UpdateResult> {
        const raw: unknown = await call(this.chain, 'update', data)
        return { updated: readNumber(raw, 'updated') ?? 0 }
    }

    /** 删除文档 */
    async remove(): Promise<RemoveResult> {
        const raw: unknown = await call(this.chain, 'remove')
        return { deleted: readNumber(raw, 'deleted') ?? 0 }
    }

    /** 实时监听单个文档 */
    watch<T = Record<string, unknown>>(options: RealtimeWatchOptions<T>): RealtimeListener {
        return createRealtimeListener(this.chain, options)
    }
}

/** 数据库服务门面 */
export class DatabaseService {
    private readonly app: CloudBaseApp

    constructor(app: CloudBaseApp) {
        this.app = app
    }

    /** 获取底层数据库实例（供高级用法使用） */
    get raw(): Chain {
        return toChain(this.app.raw.database(), 'database')
    }

    /** 获取集合引用 */
    collection(name: string): CollectionHandle {
        validateCollectionName(name)
        return new CollectionHandle(toChain(call(this.raw, 'collection', name), 'collection'))
    }

    /** 创建集合（已存在时由底层报错） */
    async createCollection(name: string): Promise<void> {
        validateCollectionName(name)
        const collection = toChain(call(this.raw, 'collection', name), 'collection')
        if (!isFunction(collection['createCollection'])) {
            throw new CloudBaseSdkError('DB_CREATE_COLLECTION_UNAVAILABLE', 'database', '当前 SDK 不支持 createCollection')
        }
        await withRetry(() => Promise.resolve(call(collection, 'createCollection')))
    }

    /** 获取命令操作符工厂（eq/neq/inc/push 等） */
    command(): Chain {
        const command = this.raw['command']
        if (!isRecord(command)) {
            throw new CloudBaseSdkError('DB_COMMAND_UNAVAILABLE', 'database', '当前 SDK 不支持 command 操作符')
        }
        return command
    }

    /** 获取正则操作符（用于模糊匹配；底层查询走 command.regexp） */
    regexp(pattern: string, options?: string): unknown {
        const regexp = this.raw['RegExp']
        if (!isFunction(regexp)) {
            throw new CloudBaseSdkError('DB_REGEXP_UNAVAILABLE', 'database', '当前 SDK 不支持 RegExp 操作符')
        }
        return Reflect.apply(regexp, this.raw, [{ regexp: pattern, ...(options ? { options } : {}) }])
    }

    /** 获取服务端时间操作符 */
    serverDate(offset?: number): unknown {
        const command = this.command()
        const serverDate = command['serverDate']
        if (!isFunction(serverDate)) {
            throw new CloudBaseSdkError('DB_SERVERDATE_UNAVAILABLE', 'database', '当前 SDK 不支持 serverDate 操作符')
        }
        return Reflect.apply(serverDate, command, [offset === undefined ? undefined : { offset }])
    }

    /** 执行事务：通过底层 runTransaction 回调（若 SDK 支持） */
    async runTransaction<T>(handler: (transaction: unknown) => Promise<T>, options?: { times?: number }): Promise<T> {
        const runTransaction = this.raw['runTransaction']
        if (!isFunction(runTransaction)) {
            throw new CloudBaseSdkError('DB_TRANSACTION_UNAVAILABLE', 'database', '当前 SDK 不支持 runTransaction')
        }
        const result: unknown = await Promise.resolve(Reflect.apply(runTransaction, this.raw, [handler, options?.times ?? 3]))
        return result as T
    }
}
