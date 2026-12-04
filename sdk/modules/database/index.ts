/**
 * NoSQL 数据库模块统一出口：服务门面、查询/聚合构建器、事务上下文与安全校验工具。
 * 复用约定：业务层统一通过 DatabaseService 访问数据库，不直接持有 SDK database 实例；
 * 聚合走 AggregatePipeline，事务内操作走 TransactionScope。
 * 关键约束：所有参数校验函数保持纯函数语义，可在服务外独立复用。
 */
export { AggregatePipeline } from './aggregate-pipeline'
export { CollectionHandle } from './collection-handle'
export { DatabaseService } from './service'
export { DocumentHandle } from './document-handle'
export { QueryBuilder } from './query-builder'
export { TransactionScope } from './transaction-scope'
export { createRealtimeListener } from './listener'
export {
    sanitizeLimit,
    sanitizeSkip,
    validateAggregateStructure,
    validateCollectionName,
    validateDocId,
    validateFilter,
    validateOrderBy,
    validateProjection,
    validateWriteData,
} from './guard'
