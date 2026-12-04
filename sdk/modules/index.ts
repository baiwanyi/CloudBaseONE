/**
 * 官方 API 能力模块统一出口：数据库门面与云存储服务。
 * 复用约定：认证、云函数、AI、模型与云托管直接使用 @cloudbase/js-sdk 官方 API；
 * 需要框架口径适配时调用 sdk/adapters 的纯函数；pg 为 Node 专用独立入口不在此聚合。
 * 关键约束：本 barrel 不触发 SDK 初始化，只聚合类型与类。
 */
export * from './database'
export * from './storage'
