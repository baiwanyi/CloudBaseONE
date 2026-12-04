/**
 * 云函数薄适配：官方选项字段白名单与连接器方法白名单。
 * 复用约定：纯函数，消费端在调用官方 callFunction / apis 前使用。
 * 关键约束：仅透传官方字段，本地选项（callback/retry 等）不得进入底层。
 */
import { CloudBaseSdkError } from '../core'

/** 官方 callFunction 接受的字段白名单 */
const FUNCTION_OPTION_KEYS = ['name', 'data', 'type', 'method', 'path', 'header', 'parse', 'query', 'search'] as const

/** APIs 连接器允许的方法白名单 */
const CONNECTOR_METHODS = new Set(['get', 'post', 'put', 'delete', 'head', 'patch', 'request'])

/** 过滤云函数选项：只保留官方字段 */
export function sanitizeFunctionOptions(options: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {}
    for (const key of FUNCTION_OPTION_KEYS) {
        if (options[key] !== undefined) result[key] = options[key]
    }
    return result
}

/** 校验 APIs 连接器方法白名单 */
export function validateConnectorMethod(method?: string): string {
    const normalized = (method ?? 'post').trim().toLowerCase()
    if (!CONNECTOR_METHODS.has(normalized)) {
        throw new CloudBaseSdkError('CONNECTOR_METHOD_INVALID', 'functions', `不支持的连接器方法: ${method ?? ''}`)
    }
    return normalized
}
