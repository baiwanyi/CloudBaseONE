/**
 * 响应渲染：按载荷形状在 JSON 包络与原始内容两个出口之间选择。
 * 复用约定：JSON 走 runtime 的 renderResponse，XML/纯文本/二进制走 renderRawResponse。
 * 关键约束：原始载荷只能覆盖 Content-Type，其余安全头沿用基线；
 * 载荷自带的附加头交由 renderRawResponse 过滤，不得借此削弱安全基线。
 */
import type { WechatScope } from './context'
import { renderRawResponse, renderResponse, type HttpResponse, type RenderInput } from '../../../packages/runtime/src/middleware'
import { isRawPayload, type WechatPayload } from '../lib/response'

/** 渲染公众号响应：原始载荷与包络共用同一入口 */
export function renderWechatResponse(input: RenderInput<WechatScope, WechatPayload>): HttpResponse {
    const payload = input.result.payload
    if (isRawPayload(payload)) {
        return renderRawResponse(
            payload.status,
            payload.body,
            payload.contentType,
            { ...input.extraHeaders, ...payload.headers },
            input.securityHeaders,
            payload.isBase64Encoded === true,
        )
    }
    return renderResponse(input.result.status, payload, input.extraHeaders, input.securityHeaders)
}
