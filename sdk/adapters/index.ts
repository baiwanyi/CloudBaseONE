/**
 * 薄适配函数统一出口：会话、存储、云函数三块纯函数适配。
 * 复用约定：主入口通过 './adapters' 聚合导出，消费端无需感知内部分块。
 * 关键约束：本文件仅聚合导出，不含初始化副作用。
 */
export { adaptSession, toOfficialSession } from './session'
export { validatePresignExpiry, validateUploadPolicy } from './storage'
export { sanitizeFunctionOptions, validateConnectorMethod } from './functions'
