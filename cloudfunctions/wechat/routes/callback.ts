/**
 * 微信回调路由：GET 服务器配置验证与 POST 消息事件推送。
 * 复用约定：签名校验、解密、幂等与回复全部委托 callback.service；
 * 账号解析与来源限流由路由级守卫完成。
 * 关键约束：回调不经过管理密钥与 JSON 守卫；响应体必须是纯文本或 XML，
 * 由入口的 render 钩子按原始内容渲染，不能包成 JSON。
 */
import type { DispatchResult, HttpGuard } from '../../../packages/runtime/src/middleware'
import type { WechatPayload } from '../lib/response'
import type { WechatRoute } from './shared'
import { requireActiveAccount } from '../lib/account.service'
import { handleEvent, handleVerify } from '../lib/callback.service'
import { createAccountGuard, createCallbackRateGuard, createCidrGuard, type WechatScope } from '../middleware'

/** 回调守卫：来源白名单 → 来源限流 → 账号解析 */
const callbackGuards: readonly HttpGuard<WechatScope>[] = [
    createCidrGuard('callback'),
    createCallbackRateGuard(),
    createAccountGuard({ requireActive: true, authMode: 'callback' }),
]

/** 回调路由 */
export const callbackRoutes: readonly WechatRoute[] = [
    {
        method: 'GET',
        path: '/callback/:account',
        guards: callbackGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const account = await requireActiveAccount(ctx.scope.account ?? '')
            return handleVerify(account, ctx.request.query)
        },
    },
    {
        method: 'POST',
        path: '/callback/:account',
        guards: callbackGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const account = await requireActiveAccount(ctx.scope.account ?? '')
            return handleEvent(account, ctx.request.query, ctx.request.rawBody)
        },
    },
]
