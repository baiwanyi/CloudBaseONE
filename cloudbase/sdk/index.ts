/**
 * zhai CloudBase SDK 统一出口：内核、官方 API 模块、基础设施与错误码工具。
 * 复用约定：所有能力从本入口按命名导入，实例统一由 CloudBaseApp 创建与持有。
 * 关键约束：本文件仅聚合导出，不含初始化副作用；密钥一律经配置注入，禁止硬编码。
 * PostgreSQL 直连能力为 Node 专用，走独立入口 './modules/pg'，不在此聚合，避免浏览器侧产物拉入 pg 驱动。
 */
export * from './core'
export * from './modules'
export * from './infra'
export * from './errors'
export * from './types'
