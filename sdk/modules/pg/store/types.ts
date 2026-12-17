/**
 * PostgreSQL 持久化 Store 公共契约：执行器端口、命名空间键值操作与建表语句。
 * 复用约定：执行器只需提供参数化 query，PgSdk 与事务上下文均可直接传入；
 * 键值操作以「命名空间 + 主键」定位记录，data 列存 JSONB，expire_at 列存毫秒时间戳；
 * 适配器把行数约束映射为受影响行数或布尔结果，供中间件状态机直接使用。
 * 关键约束：所有值一律走 $n 参数，表名经标识符转义校验，字段名需通过标识符白名单；
 * expire_at 非空且不大于当前时间视为记录不存在，正确性不依赖清理任务。
 */
import type { PgQueryParams, PgRow } from '../types'

/** 默认 kv 表名 */
export const DEFAULT_PG_KV_TABLE = 'cloudbaseone_kv'

/** 状态表释放：执行器端口只需要参数化查询，PgSdk / 事务上下文均结构兼容 */
export interface PgStoreExecutor {
    query<T extends PgRow = PgRow>(
        text: string,
        params?: PgQueryParams,
    ): Promise<{ readonly rows: T[]; readonly rowCount: number | null }>
}

/** 创建 kv Store 的选项 */
export interface PgKvStoreOptions {
    readonly executor: PgStoreExecutor
    readonly table?: string
    readonly now?: () => number
}

/** 写入选项：expireAt 为毫秒时间戳，null 或不传表示不设自动过期 */
export interface PgKvWriteOptions {
    readonly expireAt?: number | null
}

/** 命名空间持久化键值能力：所有记录按 namespace 隔离，主键在命名空间内唯一 */
export interface PgKvStore {
    readonly get: (namespace: string, id: string) => Promise<Record<string, unknown> | null>
    readonly set: (
        namespace: string,
        id: string,
        value: Record<string, unknown>,
        options?: PgKvWriteOptions,
    ) => Promise<void>
    readonly insert: (
        namespace: string,
        id: string,
        value: Record<string, unknown>,
        options?: PgKvWriteOptions,
    ) => Promise<boolean>
    readonly update: (
        namespace: string,
        id: string,
        patch: Record<string, unknown>,
        options?: PgKvWriteOptions,
    ) => Promise<number>
    readonly updateWhere: (
        namespace: string,
        id: string,
        condition: Record<string, unknown>,
        patch: Record<string, unknown>,
        options?: PgKvWriteOptions,
    ) => Promise<number>
    readonly replaceWhere: (
        namespace: string,
        id: string,
        condition: Record<string, unknown>,
        patch: Record<string, unknown>,
        options?: PgKvWriteOptions,
    ) => Promise<boolean>
    readonly updateWhereLt: (
        namespace: string,
        id: string,
        field: string,
        value: number,
        patch: Record<string, unknown>,
        options?: PgKvWriteOptions,
    ) => Promise<number>
    readonly updateWhereGt: (
        namespace: string,
        id: string,
        field: string,
        value: number,
        patch: Record<string, unknown>,
        options?: PgKvWriteOptions,
    ) => Promise<number>
    readonly inc: (
        namespace: string,
        id: string,
        field: string,
        delta: number,
        initial: Record<string, unknown>,
        options?: PgKvWriteOptions,
    ) => Promise<void>
    readonly incWhereLessThan: (
        namespace: string,
        id: string,
        field: string,
        delta: number,
        limit: number,
    ) => Promise<number>
    readonly decIfExists: (namespace: string, id: string, field: string) => Promise<number>
    readonly remove: (namespace: string, id: string) => Promise<number>
    /** 条件删除：仅当记录数据包含 condition 的全部字段时删除，返回删除数 */
    readonly removeWhere: (
        namespace: string,
        id: string,
        condition: Record<string, unknown>,
    ) => Promise<number>
    /** 清理已过期记录：按批删除，返回删除条数 */
    readonly removeExpired: (limit: number) => Promise<number>
}
