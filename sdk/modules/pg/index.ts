/**
 * PostgreSQL SDK 独立入口：连接池租约、参数化查询、事务与错误归一。
 * 复用约定：业务侧从 'sdk/modules/pg' 引入，不经 CloudBase 主入口聚合——pg 为 Node 专用驱动，
 * 混入主 barrel 会让 Webview 等浏览器侧产物在打包阶段拉入 net/tls 依赖。
 * 关键约束：实例必须经 PgSdk.create 获取并在用尽后 close；连接池按配置指纹在进程内共享。
 */
export { PgSdk, withPg } from './client'
export { PG_DEFAULT_CONFIG, buildPoolKey, resolvePgConfig, toPoolConfig, toSettingsSnapshot } from './config'
export {
    PG_ERROR_CODES,
    PgSdkError,
    createConfigError,
    getPgErrorMessage,
    isRetryablePgError,
    isUniqueViolation,
} from './errors'
export { firstRow, firstValue, mapRows, toPgField, toPgMutationResult, toPgQueryResult } from './mapper'
export { SqlFragment, escapeIdentifier, identifier, join, raw, sql, toPgStatement } from './sql'
export {
    buildPgKvSchemaSql,
    createCloudBasePgRestKvStore,
    createCloudBasePgRestRpc,
    createPgAccessTokenStore,
    createPgCircuitStore,
    createPgIdempotencyStore,
    createPgKvStore,
    createPgLockoutStore,
    createPgQuotaStore,
    createPgRestKvStore,
    createPgTaskLockStore,
    createPgWindowLimiter,
    DEFAULT_PG_KV_TABLE,
    type PgKvStore,
    type PgKvStoreOptions,
    type PgKvWriteOptions,
    type PgRestKvStoreOptions,
    type PgRestRpcClient,
    type PgRestRpcResponse,
    type PgStoreExecutor,
    type PgWindowLimiter,
    type PgWindowLimiterOptions,
} from './store'
export type * from './types'
