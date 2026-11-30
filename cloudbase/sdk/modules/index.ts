/**
 * 官方 API 能力模块统一出口：认证、数据库、云函数、存储、AI、模型、MySQL、云托管与实时推送。
 * 复用约定：所有服务类接收 CloudBaseApp 实例，保持单一实例来源。
 * 关键约束：本 barrel 不触发 SDK 初始化，仅聚合导出类型与类。
 */
export * from './auth'
export * from './database'
export * from './functions'
export * from './storage'
export { AIService, BotService, ChatModel } from './ai'
export { ModelService } from './model'
export type { ModelOperations } from './model'
export { MySQLClient, MySQLQueryBuilder, MySQLTable, QueryChain, TableResource } from './mysql'
export { CloudRunService } from './cloudrun'
export type { CloudRunDeployParams, CloudRunServiceInfo } from './cloudrun'
export * from './realtime'
