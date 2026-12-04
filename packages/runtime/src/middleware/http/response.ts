/**
 * 响应构造层：统一安全响应头，提供 JSON 与原始内容两个出口。
 * 复用约定：JSON 走 renderResponse，XML/纯文本/二进制走 renderRawResponse；
 * 两者共用同一套安全头基线与头名/头值校验。
 * 关键约束：安全头默认收紧，附加头按头名大小写不敏感去重且不得覆盖基线；头名/头值含控制字符
 * 整条丢弃；序列化失败返回六字段中文包络；204 不带 body；原始出口仅允许显式覆盖 Content-Type。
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

/** 合并附加头：过滤非法头名/头值，按头名大小写不敏感去重，不允许覆盖安全基线 */
function mergeHeaders(
    baseHeaders: Readonly<Record<string, string>>,
    extraHeaders: Readonly<Record<string, string>>,
): Record<string, string> {
    const result: Record<string, string> = { ...baseHeaders }
    const seen = new Set(Object.keys(baseHeaders).map((name) => name.toLowerCase()))
    for (const [name, value] of Object.entries(extraHeaders)) {
        if (!isValidHeaderName(name) || !isValidHeaderValue(value)) continue
        const lowered = name.toLowerCase()
        if (seen.has(lowered)) continue
        seen.add(lowered)
        result[name] = value
    }
    return result
}

/** 原始响应的兜底 Content-Type：调用方传入非法值时不输出无类型响应 */
const RAW_FALLBACK_CONTENT_TYPE = 'application/octet-stream'

/** 去掉基线中的 Content-Type：原始响应的类型由调用方显式声明 */
function withoutContentType(baseHeaders: Readonly<Record<string, string>>): Record<string, string> {
    const result: Record<string, string> = {}
    for (const [name, value] of Object.entries(baseHeaders)) {
        if (name.toLowerCase() !== 'content-type') {
            result[name] = value
        }
    }
    return result
}

/**
 * 原始内容出口：body 已是最终文本或 base64，不经 JSON 序列化。
 * contentType 合法时覆盖基线中的 Content-Type；非法时回落为 application/octet-stream。
 * 其余安全头沿用基线，附加头仍不得覆盖基线。
 */
export function renderRawResponse(
    status: number,
    body: string,
    contentType: string,
    extraHeaders: Readonly<Record<string, string>> = {},
    baseHeaders: Readonly<Record<string, string>> = DEFAULT_SECURITY_HEADERS,
    isBase64Encoded = false,
): HttpResponse {
    const headers = mergeHeaders(withoutContentType(baseHeaders), extraHeaders)
    headers['Content-Type'] = isValidHeaderValue(contentType) && contentType.length > 0
        ? contentType
        : RAW_FALLBACK_CONTENT_TYPE
    return {
        statusCode: status,
        headers,
        body,
        isBase64Encoded,
    }
}

/**
 * 统一 JSON 出口：唯一序列化点。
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
