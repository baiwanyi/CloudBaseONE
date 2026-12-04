/**
 * 响应构造层：统一安全响应头与 JSON 序列化出口。
 * 复用约定：所有分支（成功、业务失败、顶层异常、404/405）都必须经 renderResponse 返回，
 * 保证状态码、头集合与 body 形态一致；业务只需提供 payload，不关心序列化细节。
 * 关键约束：安全头默认收紧（CSP default-src 'none'、禁止嵌套、禁止缓存、nosniff），
 * 附加头不得覆盖安全基线且头名/头值含控制字符时整条丢弃，防响应头注入；
 * 序列化失败必须返回六字段中文包络，不得输出英文原文或缺字段的裸 body（S-3 / S-17）；
 * 204 不带 body（CORS 预检），其余状态码一律走 JSON 序列化。
 */
import type { HttpResponse } from './types'
import { isRecord } from '../guards'

/** 默认安全响应头：JSON 接口不需要任何资源加载，全部收紧 */
export const DEFAULT_SECURITY_HEADERS: Readonly<Record<string, string>> = {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'",
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
}

/**
 * 序列化失败时的兜底包络：六字段恒定、文案中文、请求标识尽可能保留。
 * payload 无法序列化通常是循环引用或超大对象，但顶层属性仍可读取，可据此带回 requestId。
 */
/** 兜底常量：连 requestId 都读不到时使用，保证六字段结构与中文文案 */
const FALLBACK_BODY = JSON.stringify({
    ok: false,
    requestId: '',
    action: null,
    data: null,
    error: { code: 'INTERNAL_ERROR', errcode: null, message: '响应序列化失败，请稍后重试', retryable: false },
    meta: { attempts: 0, durationMs: 0 },
})

function buildFallbackBody(payload: unknown): string {
    try {
        const requestId = isRecord(payload) && typeof payload['requestId'] === 'string' ? payload['requestId'] : ''
        return JSON.stringify({
            ok: false,
            requestId,
            action: null,
            data: null,
            error: {
                code: 'INTERNAL_ERROR',
                errcode: null,
                message: '响应序列化失败，请稍后重试',
                retryable: false,
            },
            meta: { attempts: 0, durationMs: 0 },
        })
    } catch {
        // 兜底自身也可能因 getter / Proxy 抛错，此时退回常量，保证出口永不抛出
        return FALLBACK_BODY
    }
}

/** 判断头名或头值是否含控制字符：逐码点判定，避免无界正则与注入 */
function hasControlChar(value: string): boolean {
    for (const char of value) {
        const code = char.codePointAt(0) ?? 0
        if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true
    }
    return false
}

/** RFC 7230 token：头名只允许 tchar */
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u

/** 校验头名：必须是 token 且不含控制字符 */
export function isValidHeaderName(name: string): boolean {
    return HEADER_NAME_PATTERN.test(name) && !hasControlChar(name)
}

/** 校验头值：不含 C0/DEL/C1 控制字符 */
export function isValidHeaderValue(value: string): boolean {
    return !hasControlChar(value)
}

/** 合并附加头：过滤非法头名/头值，且不允许覆盖安全基线中的任何头 */
function mergeHeaders(
    baseHeaders: Readonly<Record<string, string>>,
    extraHeaders: Readonly<Record<string, string>>,
): Record<string, string> {
    const result: Record<string, string> = { ...baseHeaders }
    for (const [name, value] of Object.entries(extraHeaders)) {
        if (!isValidHeaderName(name) || !isValidHeaderValue(value)) continue
        if (Object.prototype.hasOwnProperty.call(result, name)) continue
        result[name] = value
    }
    return result
}

/**
 * 统一响应出口：唯一序列化点。
 * extraHeaders 合并到基础头之后，但不得覆盖安全基线；含控制字符的头整条丢弃。
 * baseHeaders 允许业务替换整套安全头，缺省使用 DEFAULT_SECURITY_HEADERS。
 */
export function renderResponse(
    status: number,
    payload: unknown,
    extraHeaders: Readonly<Record<string, string>> = {},
    baseHeaders: Readonly<Record<string, string>> = DEFAULT_SECURITY_HEADERS,
): HttpResponse {
    // 204 按 HTTP 语义不带 body：CORS 预检等无内容响应不应输出 "null"
    if (status === 204) {
        return {
            statusCode: 204,
            headers: mergeHeaders(baseHeaders, extraHeaders),
            body: '',
            isBase64Encoded: false,
        }
    }
    let body: string
    try {
        // JSON.stringify(undefined/函数/Symbol) 会返回 undefined，不能直接当作 body
        const serialized: unknown = JSON.stringify(payload)
        body = typeof serialized === 'string' ? serialized : buildFallbackBody(payload)
    } catch {
        body = buildFallbackBody(payload)
    }
    return {
        statusCode: status,
        headers: mergeHeaders(baseHeaders, extraHeaders),
        body,
        isBase64Encoded: false,
    }
}
