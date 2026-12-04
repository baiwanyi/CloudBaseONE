/**
 * 响应解析层：解析微信返回内容、归一 errcode，并按能力声明分流 JSON 与二进制响应。
 * 复用约定：错误码分类取自 errors，结果形状取自 types。
 * 关键约束：先判 HTTP 状态再读响应体；HTTP 错误不解析 body；二进制响应只在声明 raw 的能力上启用。
 */
import type { WechatCallResult } from '../types'
import { fromErrcode, WechatApiError } from '../errors'

/** 判断普通对象：排除 null 与数组 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 解析 JSON 响应并检查 errcode：errcode 非 0 一律抛归一错误 */
function parseJsonPayload(text: string): Record<string, unknown> {
    if (text.length === 0) return {}
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch (error) {
        throw new WechatApiError({
            code: 'WECHAT_RESPONSE_INVALID',
            message: '微信接口返回了无法解析的内容',
            kind: 'business',
            cause: error,
        })
    }
    if (!isRecord(parsed)) {
        throw new WechatApiError({ code: 'WECHAT_RESPONSE_INVALID', message: '微信接口返回结构不合法' })
    }
    const errcode = parsed['errcode']
    if (typeof errcode === 'number' && errcode !== 0) {
        throw fromErrcode(errcode)
    }
    return parsed
}

/** 解析响应：HTTP 失败直接抛错；raw 能力按 content-type 返回二进制或 JSON */
export async function parseWechatResponse(response: Response, spec: { readonly raw?: boolean }): Promise<WechatCallResult> {
    if (!response.ok) {
        throw new WechatApiError({
            code: 'WECHAT_HTTP_ERROR',
            message: `微信接口返回 HTTP ${response.status}`,
            retryable: response.status >= 500,
            kind: 'network',
        })
    }
    const contentType = response.headers.get('content-type')
    if (spec.raw === true && contentType !== null && !contentType.includes('json')) {
        return { payload: null, raw: new Uint8Array(await response.arrayBuffer()), contentType }
    }
    const text = await response.text()
    return { payload: parseJsonPayload(text), raw: null, contentType }
}
