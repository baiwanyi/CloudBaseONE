/**
 * NoSQL 数据库模块统一出口：服务门面、查询构建器与安全校验工具。
 * 复用约定：业务层统一通过 DatabaseService 访问数据库，不直接持有 SDK database 实例。
 * 关键约束：所有参数校验函数保持纯函数语义，可在服务外独立复用。
 */
export { CollectionHandle, DatabaseService, DocumentHandle, QueryBuilder } from './service'
export { createRealtimeListener } from './listener'
export {
    sanitizeLimit,
    sanitizeSkip,
    validateCollectionName,
    validateDocId,
    validateFilter,
    validateOrderBy,
} from './guard'
