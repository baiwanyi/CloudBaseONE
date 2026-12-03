/**
 * zhai CloudBase SDK 统一出口：内核与官方 API 模块。
 * 复用约定：所有能力从本入口按命名导入，实例统一由 CloudBaseApp 创建与持有。
 * 关键约束：本文件仅聚合导出，不含初始化副作用；密钥一律经配置注入，禁止硬编码。
 * PostgreSQL 直连能力为 Node 专用，走独立入口 './modules/pg'，不在此聚合，避免浏览器侧产物拉入 pg 驱动。
 * 接线现状：生产侧只有 cloudfunctions/wechat/lib/repository.ts 使用 CloudBaseApp 与 DatabaseService，
 * 其余模块（auth / storage / functions / ai / model / cloudrun）为未接线的预留能力且无测试覆盖，
 * 升级 @cloudbase/js-sdk 或改动这些模块时须自行验证；不要按「在用代码」对待。
 */
export * from './core'
export * from './modules'
export * from './types'
