/**
 * 通用能力调用路由：POST /wechat/api/{account}/call。
 * 复用约定：能力白名单与类型守卫来自 wechat-mp，调用编排委托 gateway。
 * 关键约束：只接受能力表中登记且非 multipart 的名字（上传走语义化素材端点）；
 * 参数必须是 JSON 对象，禁止携带 URL 或 access_token（令牌由服务端注入）。
 */
import { readBody, readBooleanField, readObjectField, readStringField } from './shared'
import type { DispatchResult, HttpGuard } from '../../../packages/runtime/src/middleware'
import type { WechatRoute } from './shared'
import { getCapability, isCapabilityName } from '../../../packages/wechat-mp/src'
import { requireActiveAccount } from '../lib/account.service'
import { invokeCapability } from '../lib/gateway'
import { MESSAGES } from '../lib/messages'
import { type WechatPayload, WechatRequestError } from '../lib/response'
import { createAccountGuard, createAdminGuard, createAdminRateGuard, createCidrGuard, createJsonGuard, type WechatScope } from '../middleware'

/** 代理面守卫：来源白名单 → JSON → 管理密钥 → 限流 → 账号解析 */
const proxyGuards: readonly HttpGuard<WechatScope>[] = [
    createCidrGuard('admin'),
    createJsonGuard(),
    createAdminGuard(),
    createAdminRateGuard(),
    createAccountGuard({ requireActive: true, authMode: 'admin' }),
]

/** 通用能力调用路由 */
export const proxyCallRoutes: readonly WechatRoute[] = [
    {
        method: 'POST',
        path: '/api/:account/call',
        guards: proxyGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const body = readBody(ctx.request)
            const capability = readStringField(body, 'capability') ?? ''
            if (!isCapabilityName(capability)) {
                throw new WechatRequestError(400, 'CAPABILITY_UNKNOWN', MESSAGES.capabilityUnknown)
            }
            const spec = getCapability(capability)
            if (spec === null || spec.body === 'multipart') {
                throw new WechatRequestError(400, 'CAPABILITY_UNKNOWN', '该能力请使用对应的素材上传端点')
            }
            const params = readObjectField(body, 'params') ?? {}
            const account = await requireActiveAccount(ctx.scope.account ?? '')
            ctx.scope.capability = capability
            ctx.scope.action = `wechat/${capability}`
            return invokeCapability(ctx.scope, {
                account,
                capability,
                params,
                rawRequested: readBooleanField(body, 'raw') === true || ctx.request.query['raw'] === '1',
            })
        },
    },
]
