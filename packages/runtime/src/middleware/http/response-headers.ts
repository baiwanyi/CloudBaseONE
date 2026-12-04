/**
 * 响应头收集：从原始事件读取 Origin，并分别降级地合并 CORS 头与业务附加头。
 * 复用约定：CORS 口径由 ./cors 决定，事件形状判定复用 guards/isRecord；
 * 业务附加头通过回调注入，本模块不感知 HttpFunctionOptions 等上层类型。
 * 关键约束：CORS 与附加头各自独立 try，任一项解析失败都不能连带丢失另一项；
 * 6 项安全头由 renderResponse 统一补齐，本模块只产出需要合并的增量头。
 */
import { resolveCorsHeaders } from './cors'
import type { DispatchResult } from './types'
import { isRecord } from '../guards'

/** 按头名读取原始事件头：键大小写不敏感，避免平台保留原始大小写时漏读 */
export function readEventHeader(event: unknown, name: string): string | undefined {
    if (!isRecord(event)) return undefined
    const headers = event['headers']
    if (!isRecord(headers)) return undefined
    const lowerName = name.toLowerCase()
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === lowerName && typeof value === 'string') return value
    }
    return undefined
}

/** 从原始事件读取 Origin：解析失败或守卫抛错时仍能为错误响应附上 CORS 头 */
export function readEventOrigin(event: unknown): string | undefined {
    return readEventHeader(event, 'origin')
}

/** 收集 CORS 与钩子附加头；两项各自降级，避免一项失败连带丢失另一项 */
export function collectResponseHeaders<TPayload, TScope>(
    requestOrigin: string | undefined,
    corsOrigins: readonly string[] | (() => readonly string[]),
    extraHeadersFor: ((result: DispatchResult<TPayload>, scope: TScope) => Readonly<Record<string, string>> | undefined) | undefined,
    result: DispatchResult<TPayload>,
    scope: TScope,
): Readonly<Record<string, string>> {
    const extraHeaders: Record<string, string> = {}
    try {
        const allowedOrigins = typeof corsOrigins === 'function' ? corsOrigins() : corsOrigins
        Object.assign(extraHeaders, resolveCorsHeaders(requestOrigin, allowedOrigins))
    } catch {
        // CORS 解析失败按「不加头」处理，6 项安全头由 renderResponse 补齐
    }
    try {
        Object.assign(extraHeaders, extraHeadersFor?.(result, scope) ?? {})
    } catch {
        // 附加头解析失败同样按「不加头」处理，不影响已收集的 CORS 头
    }
    return extraHeaders
}
