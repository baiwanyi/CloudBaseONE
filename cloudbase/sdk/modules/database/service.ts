/**
 * CloudBase 文档数据库服务：集合/文档/查询/聚合/事务与操作符工厂。
 * 复用约定：database() 实例由 CloudBaseApp 统一提供，结果经守卫归一为稳定 DTO；
 * 写入载荷统一经 validateWriteData 校验，聚合与事务由门面类屏蔽底层链式细节。
 * 关键约束：写操作不自动重试（避免重复写）；读操作重试；addAll 按官方约定逐条并发写入；
 * 实时监听返回可关闭句柄；事务上下文仅在回调内有效。
 */
import {
    sanitizeLimit,
    sanitizeSkip,
    validateCollectionName,
    validateDocId,
    validateFilter,
    validateOrderBy,
    validateProjection,
    validateWriteData,
} from './guard'
import { createRealtimeListener } from './listener'
import type { CloudBaseApp } from '../../core'
import type {
    AddResult,
    AggregateResult,
    AggregateStage,
    CountResult,
    GetResult,
    OrderByDirection,
    QueryCondition,
    QueryOperator,
    RealtimeListener,
    RealtimeWatchOptions,
    RemoveResult,
    SetResult,
    TransactionOptions,
    UpdateOperator,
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

/** 批量新增的单批并发上限：兼顾吞吐与连接池/限流压力 */
const ADD_ALL_BATCH_SIZE = 20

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

/**
 * 聚合管道门面：按官方链式阶段组装，end() 取结果。
 * 阶段值原样透传，SDK 新增阶段可经 raw 扩展。
 */
export class AggregatePipeline {
    private readonly chain: Chain

    constructor(chain: Chain) {
        this.chain = chain
    }

    /** 底层聚合对象，用于官方新增阶段的扩展调用 */
    get raw(): Chain {
        return this.chain
    }

    /** 追加一个聚合阶段 */
    private next(stage: AggregateStage, value: unknown): AggregatePipeline {
        return new AggregatePipeline(toChain(call(this.chain, stage, value), stage))
    }

    /** 过滤阶段 */
    match(condition: QueryCondition): AggregatePipeline {
        validateFilter(condition)
        return this.next('match', condition)
    }

    /** 分组阶段（_id 为分组键，其余为聚合表达式） */
    group(spec: Record<string, unknown>): AggregatePipeline {
        return this.next('group', spec)
    }

    /** 排序阶段：值只能为 1（升序）或 -1（降序） */
    sort(spec: Record<string, 1 | -1>): AggregatePipeline {
        return this.next('sort', spec)
    }

    /** 字段裁剪阶段 */
    project(spec: Record<string, unknown>): AggregatePipeline {
        return this.next('project', spec)
    }

    /** 限制输出条数 */
    limit(value: number): AggregatePipeline {
        return this.next('limit', sanitizeLimit(value))
    }

    /** 跳过条数 */
    skip(value: number): AggregatePipeline {
        return this.next('skip', sanitizeSkip(value))
    }

    /** 关联查询阶段 */
    lookup(options: Record<string, unknown>): AggregatePipeline {
        return this.next('lookup', options)
    }

    /** 展开数组阶段 */
    unwind(options: string | Record<string, unknown>): AggregatePipeline {
        return this.next('unwind', options)
    }

    /** 增加计算字段阶段 */
    addFields(fields: Record<string, unknown>): AggregatePipeline {
        return this.next('addFields', fields)
    }

    /** 计数阶段 */
    count(field: string): AggregatePipeline {
        if (field.trim().length === 0) {
            throw new CloudBaseSdkError('DB_INVALID_AGGREGATE', 'database', 'count 字段名不能为空')
        }
        return this.next('count', field)
    }

    /**
     * 执行聚合管道。
     * @returns 聚合结果与可选 requestId
     */
    async end<T extends Record<string, unknown> = Record<string, unknown>>(): Promise<AggregateResult<T>> {
        const raw: unknown = await withRetry(() => Promise.resolve(call(this.chain, 'end')))
        const requestId = readString(raw, 'requestId')
        return {
            data: readDataArray(raw).map((row) => row as T),
            ...(requestId === undefined ? {} : { requestId }),
        }
    }
}

/** 查询构建器：封装 where/orderBy/limit/skip/field 链式调用 */
export class QueryBuilder {
    private readonly chain: Chain

    constructor(chain: Chain) {
        this.chain = chain
    }

    /** 底层查询对象，用于官方新增能力的扩展调用 */
    get raw(): Chain {
        return this.chain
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

    /** 指定返回字段（投影口径与 DocumentHandle.field 一致） */
    field(fields: Record<string, boolean | 0 | 1>): QueryBuilder {
        validateProjection(fields)
        return new QueryBuilder(toChain(call(this.chain, 'field', fields), 'field'))
    }

    /** 执行查询 */
    async get(): Promise<GetResult> {
        const raw: unknown = await withRetry(() => Promise.resolve(call(this.chain, 'get')))
        return { data: readDataArray(raw) }
    }

    /** 条件更新：返回受影响条数（不重试） */
    async update(data: Record<string, unknown>): Promise<UpdateResult> {
        validateWriteData(data)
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

    /** 获取聚合管道（链式阶段 + end） */
    aggregate(): AggregatePipeline {
        return new AggregatePipeline(toChain(call(this.chain, 'aggregate'), 'aggregate'))
    }
}

/** 集合引用：封装文档级 CRUD 与集合级查询 */
export class CollectionHandle {
    private readonly chain: Chain

    constructor(chain: Chain) {
        this.chain = chain
    }

    /** 底层集合对象，用于官方新增能力的扩展调用 */
    get raw(): Chain {
        return this.chain
    }

    /** 取文档引用 */
    doc(id: string): DocumentHandle {
        validateDocId(id)
        return new DocumentHandle(toChain(call(this.chain, 'doc', id), 'doc'))
    }

    /**
     * 新增单条文档。
     * 项目约定允许携带 _id 以判定主键冲突（幂等占位），但禁止手写 _openid。
     */
    async add(data: Record<string, unknown>): Promise<AddResult> {
        validateWriteData(data, { allowId: true })
        const raw: unknown = await call(this.chain, 'add', data)
        return toAddResult(raw, false)
    }

    /**
     * 批量新增（官方约定为逐条写入，此处以 Promise.all 并发执行）。
     * @param docs 文档数组
     * @returns 成功写入的 ID 列表
     */
    async addAll(docs: Array<Record<string, unknown>>): Promise<AddResult> {
        if (docs.length === 0) return { ids: [] }
        for (const doc of docs) validateWriteData(doc, { allowId: true })
        const ids: string[] = []
        // 分批并发：一次 Promise.all 上千条会同时打满连接池并触发限流
        for (let index = 0; index < docs.length; index += ADD_ALL_BATCH_SIZE) {
            const batch = docs.slice(index, index + ADD_ALL_BATCH_SIZE)
            const results = await Promise.all(batch.map((doc) => this.add(doc)))
            for (const item of results) {
                if (item.id !== undefined) ids.push(item.id)
            }
        }
        return { ids }
    }

    /** 创建查询（空条件） */
    where(condition: QueryCondition = {}): QueryBuilder {
        validateFilter(condition)
        return new QueryBuilder(toChain(call(this.chain, 'where', condition), 'where'))
    }

    /** 查询全部（默认 limit 20，与官方一致） */
    async get(): Promise<GetResult> {
        const raw: unknown = await withRetry(() => Promise.resolve(call(this.chain, 'get')))
        return { data: readDataArray(raw) }
    }

    /** 统计集合文档数 */
    async count(): Promise<CountResult> {
        const raw: unknown = await withRetry(() => Promise.resolve(call(this.chain, 'count')))
        return { total: readNumber(raw, 'total') ?? 0 }
    }

    /** 获取聚合管道（链式阶段 + end） */
    aggregate(): AggregatePipeline {
        return new AggregatePipeline(toChain(call(this.chain, 'aggregate'), 'aggregate'))
    }
}

/** 文档引用：封装单文档读写 */
export class DocumentHandle {
    private readonly chain: Chain

    constructor(chain: Chain) {
        this.chain = chain
    }

    /** 底层文档对象，用于官方新增能力的扩展调用 */
    get raw(): Chain {
        return this.chain
    }

    /** 指定返回字段（官方 doc().field()） */
    field(projection: Record<string, boolean | 0 | 1>): DocumentHandle {
        validateProjection(projection)
        return new DocumentHandle(toChain(call(this.chain, 'field', projection), 'field'))
    }

    /** 读取文档，不存在返回空数组（与官方语义一致） */
    async get(): Promise<GetResult> {
        const raw: unknown = await withRetry(() => Promise.resolve(call(this.chain, 'get')))
        return { data: readDataArray(raw) }
    }

    /** 覆盖写入（不存在则创建）：载荷不得包含 _id/_openid */
    async set(data: Record<string, unknown>): Promise<SetResult> {
        validateWriteData(data)
        const raw: unknown = await call(this.chain, 'set', data)
        return { updated: readNumber(raw, 'updated') ?? 0, created: readNumber(raw, 'created') }
    }

    /** 局部更新：载荷不得包含 _id/_openid */
    async update(data: Record<string, unknown>): Promise<UpdateResult> {
        validateWriteData(data)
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

/**
 * 事务上下文：仅暴露集合入口，底层事务对象不在回调外泄露。
 * 事务结束时连接由 SDK 回收，禁止把该对象保存到回调外使用。
 */
export class TransactionScope {
    private readonly tx: Chain

    constructor(tx: Chain) {
        this.tx = tx
    }

    /** 取事务内集合引用 */
    collection(name: string): CollectionHandle {
        validateCollectionName(name)
        return new CollectionHandle(toChain(call(this.tx, 'collection', name), 'collection'))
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

    /**
     * 生成查询比较操作符（eq/neq/lt/lte/gt/gte），供 where 条件使用。
     * @param operator 操作符名
     * @param value 比较值
     */
    compare(operator: QueryOperator, value: unknown): unknown {
        return this.invokeCommand(operator, [value])
    }

    /**
     * 生成字段更新操作符（inc/mul/push/pull/remove/set），供 update 载荷使用。
     * @param operator 操作符名
     * @param value 操作数；remove 无需传值
     */
    fieldUpdate(operator: UpdateOperator, value?: unknown): unknown {
        return this.invokeCommand(operator, value === undefined ? [] : [value])
    }

    /** 在 command 工厂上调用操作符，缺失时给出明确错误 */
    private invokeCommand(operator: string, args: unknown[]): unknown {
        const command = this.command()
        const fn = command[operator]
        if (!isFunction(fn)) {
            throw new CloudBaseSdkError(
                `DB_COMMAND_NOT_SUPPORTED:${operator}`,
                'database',
                `当前 SDK 不支持 command.${operator}`,
            )
        }
        return Reflect.apply(fn, command, args)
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

    /**
     * 执行事务：回调内通过 TransactionScope 操作集合，SDK 负责提交/回滚。
     * @param handler 事务体
     * @param options.times 冲突重试次数，默认 3
     * @returns 事务体返回值
     */
    async runTransaction<T>(
        handler: (transaction: TransactionScope) => Promise<T>,
        options?: TransactionOptions,
    ): Promise<T> {
        const runTransaction = this.raw['runTransaction']
        if (!isFunction(runTransaction)) {
            throw new CloudBaseSdkError('DB_TRANSACTION_UNAVAILABLE', 'database', '当前 SDK 不支持 runTransaction')
        }
        const wrapped = async (transaction: unknown): Promise<T> =>
            handler(new TransactionScope(toChain(transaction, 'transaction')))
        const result: unknown = await Promise.resolve(
            Reflect.apply(runTransaction, this.raw, [wrapped, options?.times ?? 3]),
        )
        return result as T
    }
}
