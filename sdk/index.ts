/**
 * CloudBase SDK 统一出口：内核、数据库门面与薄适配函数。
 * 复用约定：所有能力从本入口按命名导入，实例统一由 CloudBaseApp 创建与持有。
 * 关键约束：本文件仅聚合导出，不含初始化副作用；密钥一律经配置注入，禁止硬编码。
 * PostgreSQL 直连为 Node 专用，走独立入口 './modules/pg'，避免浏览器产物拉入 pg 驱动。
 * 定位见 docs/adr-002-sdk-thin-wrapper.md：官方已覆盖的能力由消费端直接调用。
 */
export * from './core'
export * from './modules'
export * from './adapters'
export * from './types'
