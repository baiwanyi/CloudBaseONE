/**
 * CloudBase MySQL 关系型数据库服务：PostgREST 风格链式查询与 CRUD 操作。
 * 复用约定：由 MySQLClient.from(table) 创建构建器，await 构建器即执行查询。
 * 关键约束：表名/列名经正则白名单校验；过滤器仅允许预定义操作符；写操作不自动重试。
 */
import type { CloudBaseApp } from '../core'
import type { MySQLResult } from '../types'
import { CloudBaseSdkError, invokeMethod, isFunction, isRecord, toPaginatedList, toRecord, withRetry } from '../core'

/** 标识符白名单：字母、数字、$、下划线 */
const IDENTIFIER_PATTERN = /^[A-Za-z0-9_$]{1,64}$/
/** 校验表名或列名 */
function validateIdentifier(value: string, label: string): void {
    if (!IDENTIFIER_PATTERN.test(value)) {
        throw new CloudBaseSdkError('MYSQL_INVALID_IDENTIFIER', 'database', `无效的${label}: ${value}`)
    }
}

/** 链式查询对象：内部保存底层记录，通过方法名动态调用 */
export class QueryChain {
    private readonly target: Record<string, unknown>

    constructor(target: Record<string, unknown>) {
        this.target = target
    }

    /** 调用链式方法并返回新包装 */
    call(method: string, ...args: unknown[]): QueryChain {
        return new QueryChain(toRecord(invokeMethod(this.target, method, args, {
            code: 'MYSQL_METHOD_NOT_SUPPORTED',
            category: 'database',
        })))
    }

    /** 获取底层记录（用于执行 then） */
    get raw(): Record<string, unknown> {
        return this.target
    }
}

/** 将底层表资源收窄为表包装 */
function toTableResource(value: unknown): TableResource {
    if (!isRecord(value)) {
        throw new CloudBaseSdkError('MYSQL_TABLE_INVALID', 'database', '底层表资源结构无效')
    }
    return new TableResource(value)
}

/** 表资源包装： CRUD 入口 */
export class TableResource {
    private readonly target: Record<string, unknown>

    constructor(target: Record<string, unknown>) {
        this.target = target
    }

    private invoke(method: string, args: unknown[]): QueryChain {
        return new QueryChain(toRecord(invokeMethod(this.target, method, args, {
            code: 'MYSQL_METHOD_NOT_SUPPORTED',
            category: 'database',
        })))
    }

    select(columns: string): QueryChain {
        for (const raw of columns.split(',')) {
            const segment = raw.trim()
            if (segment === '*') continue
            for (const part of segment.split('.')) {
                validateIdentifier(part, '列名')
            }
        }
        return this.invoke('select', [columns])
    }
    insert(data: Record<string, unknown>): QueryChain {
        return this.invoke('insert', [data])
    }
    update(data: Record<string, unknown>): QueryChain {
        return this.invoke('update', [data])
    }
    upsert(data: Record<string, unknown>): QueryChain {
        return this.invoke('upsert', [data])
    }
    delete(): QueryChain {
        return this.invoke('delete', [])
    }
}

/** 查询构建器：实现 PromiseLike，可直接 await */
export class MySQLQueryBuilder implements PromiseLike<MySQLResult> {
    private chain: QueryChain
    private readonly isReadonly: boolean

    constructor(chain: QueryChain, isReadonly = true) {
        this.chain = chain
        this.isReadonly = isReadonly
    }

    /** 应用需要列名校验的过滤操作 */
    private applyFilter(method: string, column: string, value: unknown): this {
        validateIdentifier(column, '列名')
        this.chain = this.chain.call(method, column, value)
        return this
    }

    /** 等值过滤 */
    eq(column: string, value: unknown): this {
        return this.applyFilter('eq', column, value)
    }

    /** 不等过滤 */
    neq(column: string, value: unknown): this {
        return this.applyFilter('neq', column, value)
    }

    /** 大于过滤 */
    gt(column: string, value: unknown): this {
        return this.applyFilter('gt', column, value)
    }

    /** 大于等于过滤 */
    gte(column: string, value: unknown): this {
        return this.applyFilter('gte', column, value)
    }

    /** 小于过滤 */
    lt(column: string, value: unknown): this {
        return this.applyFilter('lt', column, value)
    }

    /** 小于等于过滤 */
    lte(column: string, value: unknown): this {
        return this.applyFilter('lte', column, value)
    }

    /** 模糊匹配 */
    like(column: string, value: string): this {
        return this.applyFilter('like', column, value)
    }

    /** 空值判断 */
    is(column: string, value: unknown): this {
        return this.applyFilter('is', column, value)
    }

    /** Inclusion 过滤 */
    in(column: string, values: unknown[]): this {
        return this.applyFilter('in', column, values)
    }

    /** 排序 */
    order(column: string, ascending = true): this {
        return this.applyFilter('order', column, { ascending })
    }

    /** 限制条数 */
    limit(count: number): this {
        if (!Number.isInteger(count) || count < 0) {
            throw new CloudBaseSdkError('MYSQL_INVALID_LIMIT', 'database', 'limit 必须为非负整数')
        }
        this.chain = this.chain.call('limit', count)
        return this
    }

    /** 范围分页 */
    range(from: number, to: number): this {
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from) {
            throw new CloudBaseSdkError('MYSQL_INVALID_RANGE', 'database', 'range 参数无效')
        }
        this.chain = this.chain.call('range', from, to)
        return this
    }

    /** 返回单条（无结果时报错） */
    single(): this {
        this.chain = this.chain.call('single')
        return this
    }

    /** 返回单条（无结果返回 null） */
    maybeSingle(): this {
        this.chain = this.chain.call('maybeSingle')
        return this
    }

    /** 显式执行查询 */
    async execute(): Promise<MySQLResult> {
        const target = this.chain.raw
        const then = target['then']
        if (!isFunction(then)) {
            throw new CloudBaseSdkError('MYSQL_NOT_EXECUTABLE', 'database', '当前查询构建器不可执行')
        }
        const run = (): Promise<unknown> => Promise.resolve(Reflect.apply(then, target, []))
        const raw: unknown = this.isReadonly ? await withRetry(run) : await run()
        return toMySQLResult(raw)
    }

    /** PromiseLike：支持直接 await */
    then<TResult1 = MySQLResult, TResult2 = never>(
        onfulfilled?: ((value: MySQLResult) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): PromiseLike<TResult1 | TResult2> {
        return this.execute().then(onfulfilled, onrejected)
    }
}

/** MySQL 客户端门面 */
export class MySQLClient {
    private readonly app: CloudBaseApp

    constructor(app: CloudBaseApp) {
        this.app = app
    }

    /**
     * 获取表查询构建器。
     * @param table 表名（白名单校验）
     * @returns 可执行 CRUD 的查询构建器集合
     */
    from(table: string): MySQLTable {
        validateIdentifier(table, '表名')
        return new MySQLTable(this.app, table)
    }
}

/** 表级 CRUD 入口 */
export class MySQLTable {
    private readonly app: CloudBaseApp
    private readonly table: string

    constructor(app: CloudBaseApp, table: string) {
        this.app = app
        this.table = table
    }

    /** 获取底层表资源：官方入口为 app.mysql.from(table)（兼容旧版 mysql().from） */
    private get resource(): TableResource {
        const raw = this.app.raw
        let instance: unknown = Reflect.get(raw, 'mysql')
        if (isFunction(instance)) {
            instance = Reflect.apply(instance, raw, [])
        }
        if (!isRecord(instance) || !isFunction(instance['from'])) {
            throw new CloudBaseSdkError('MYSQL_UNAVAILABLE', 'database', '当前 SDK 不支持 mysql.from 能力')
        }
        return toTableResource(Reflect.apply(instance['from'], instance, [this.table]))
    }

    /** 查询（默认选择全部列） */
    select(columns = '*'): MySQLQueryBuilder {
        return new MySQLQueryBuilder(this.resource.select(columns))
    }

    /** 插入数据 */
    insert(data: Record<string, unknown>): MySQLQueryBuilder {
        return new MySQLQueryBuilder(this.resource.insert(data), false)
    }

    /** 更新数据 */
    update(data: Record<string, unknown>): MySQLQueryBuilder {
        return new MySQLQueryBuilder(this.resource.update(data), false)
    }

    /** 覆盖写入 */
    upsert(data: Record<string, unknown>): MySQLQueryBuilder {
        return new MySQLQueryBuilder(this.resource.upsert(data), false)
    }

    /** 删除数据 */
    delete(): MySQLQueryBuilder {
        return new MySQLQueryBuilder(this.resource.delete(), false)
    }
}

/** 归一化 MySQL 结果 */
function toMySQLResult(raw: unknown): MySQLResult {
    return toPaginatedList<MySQLResult>(raw, ['count'])
}
