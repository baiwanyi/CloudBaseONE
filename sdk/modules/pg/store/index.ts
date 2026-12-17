/**
 * PostgreSQL 持久化 Store 出口：建表语句、命名空间键值 Store 与各状态机存储适配器。
 * 复用约定：从 'cloudbaseone/sdk/pg' 或本目录引入；执行器传 PgSdk 或事务上下文；
 * 适配器分别对齐运行时中间件、设备鉴权与小程序令牌的存储契约。
 * 关键约束：建表由迁移流程执行，Store 只生成语句不执行 DDL；所有写入值走参数化查询。
 */
export {
    createPgAccessTokenStore,
    createPgCircuitStore,
    createPgIdempotencyStore,
    createPgLockoutStore,
    createPgQuotaStore,
    createPgTaskLockStore,
    createPgWindowLimiter,
    type PgWindowLimiter,
    type PgWindowLimiterOptions,
} from './adapters'
export { buildPgKvSchemaSql, createPgKvStore } from './kv'
export {
    createCloudBasePgRestKvStore,
    createCloudBasePgRestRpc,
    createPgRestKvStore,
    type PgRestKvStoreOptions,
    type PgRestRpcClient,
    type PgRestRpcResponse,
} from './rest-kv'
export {
    DEFAULT_PG_KV_TABLE,
    type PgKvStore,
    type PgKvStoreOptions,
    type PgKvWriteOptions,
    type PgStoreExecutor,
} from './types'
