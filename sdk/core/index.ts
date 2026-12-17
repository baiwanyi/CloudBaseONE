/**
 * SDK 内核统一出口：应用实例管理、小程序调用上下文读取与错误/重试/安全工具。
 * 复用约定：业务模块一律从本 barrel 引入内核能力，保持单一引用路径。
 * 关键约束：仅导出稳定契约，底层 SDK 类型以 SdkApp/SdkAuth/SdkDatabase 别名暴露。
 */
export { CloudBaseApp } from './app'
export type { SdkApp, SdkAuth, SdkDatabase } from './app'
export { isProductionEnv } from './env'
export { CloudBaseSdkError, getSafeErrorMessage, isNotFoundErrorCode } from './errors'
export { isRetryable, withRetry } from './retry'
export type { RetryOptions } from './retry'
export { sanitizeHeaders, sanitizeSecret, validateUrl } from './security'
export { isFunction, isRecord, readDataArray, readNumber, readRecordArray, readString, toRecord } from './guards'
export { invokeMethod, invokeWithRetry, unwrapResponse } from './invoke'
export type { InvokeOptions } from './invoke'
export { toPaginatedList, unwrapData } from './response'
export { buildInitOptions } from './init-options'
export type { MemoryStorage } from './init-options'
export { getWechatMiniContext, type WechatMiniContext } from './wechat-context'
