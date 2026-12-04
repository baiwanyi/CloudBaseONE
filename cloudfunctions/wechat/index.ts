/**
 * 公众号中转服务入口：单一 Web 函数承载管理面、代理面与微信回调三类流量。
 * 复用约定：事件归一、路由匹配、守卫链与双出口渲染由 runtime 编排；
 * 微信协议、能力白名单与令牌策略来自 packages/wechat-mp，存储与配置留在本函数 lib。
 * 关键约束：网关可能剥掉 /wechat 前缀，必须在进入路由前补回；回调响应是纯文本或 XML，
 * 必须经 render 钩子输出而非 JSON 序列化；审计落库在响应前完成，失败只降级不阻断。
 */
import { MESSAGES, methodNotAllowedMessage } from './lib/messages'
import { failResult, normalizeRouteError, notFoundResult, type WechatPayload } from './lib/response'
import { API_PREFIX, readHttpPath, withPath } from './lib/route-path'
import { runCompletion } from './lib/telemetry.service'
import { createWechatScope, renderWechatResponse, type WechatScope } from './middleware'
import { routes } from './routes'
import { defineFunction } from '../../packages/runtime/src/core'
import { createRequestId, type DispatchResult, type HttpResponse } from '../../packages/runtime/src/middleware'
import { createEnvelopeNormalizer, type NormalizedFailure } from '../../packages/runtime/src/shared/error-normalizer'

/** 错误归一：业务错误、请求错误与微信域错误统一映射，未识别异常落到 500 兜底 */
const normalizeError = createEnvelopeNormalizer<WechatPayload, WechatScope>({
    mapError: (error, scope): NormalizedFailure<WechatPayload> => normalizeRouteError(error, scope, MESSAGES.internal),
    fallback: (error, scope): NormalizedFailure<WechatPayload> => normalizeRouteError(error, scope, MESSAGES.internal),
})

/** 路由入口：管理面、回调面与代理面共用同一套编排 */
const routerMain = defineFunction<WechatScope, WechatPayload>({
    pathPrefix: API_PREFIX,
    createScope: createWechatScope,
    createRequestId,
    routes,
    render: renderWechatResponse,
    onMiss: (ctx, miss): DispatchResult<WechatPayload> => (
        miss.status === 404
            ? notFoundResult(ctx.scope)
            : failResult(ctx.scope, 405, 'METHOD_NOT_ALLOWED', methodNotAllowedMessage(miss.allowed))
    ),
    normalizeError,
    // 审计必须在响应前写完，规避云函数返回后实例冻结导致日志丢失
    shouldAwaitCompletion: true,
    onCompleted: async (input): Promise<void> => {
        await runCompletion(input)
    },
})

/** 云函数入口：先按网关约定补全路径，再交给路由表 */
export async function main(event: unknown): Promise<HttpResponse> {
    return routerMain(withPath(event, readHttpPath(event)))
}
