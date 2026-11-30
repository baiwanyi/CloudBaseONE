/**
 * 官方 API 能力模块统一出口：认证、文档数据库、云函数、存储、AI、数据模型、云托管与实时推送。
 * 复用约定：所有服务类接收 CloudBaseApp 实例，保持单一实例来源。
 * 关键约束：本 barrel 不触发 SDK 初始化，仅聚合导出类型与类；数据库统一走文档数据库
 * （`app.database()`，由 PostgreSQL 的 pgdoc 承载），不再提供 MySQL 入口；
 * PostgreSQL 直连封装位于 ./pg，为 Node 专用独立入口，刻意不在此聚合，避免浏览器侧拉入 pg 驱动。
 * 接线现状：生产侧只使用 DatabaseService，auth / storage / functions / ai / model / cloudrun
 * 均为未接线的预留能力且无测试覆盖，不要按「在用代码」对待。
 */
export * from './auth'
export * from './database'
export * from './functions'
export * from './storage'
export { AIService, BotService, ChatModel } from './ai'
export { ModelService } from './model'
export type { ModelOperations } from './model'
export { CloudRunService } from './cloudrun'
export type { CloudRunDeployParams, CloudRunServiceInfo } from './cloudrun'
