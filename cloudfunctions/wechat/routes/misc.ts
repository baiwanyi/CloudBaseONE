/**
 * 其它常用能力路由：二维码、短链、jsapi_ticket、回调 IP、配额清理与自动回复查询。
 * 复用约定：固定能力走 createCapabilityRoute；jsapi_ticket 与服务内刷新走自定义 handler。
 * 关键约束：二维码图片为二进制，必须带 raw=1 才返回图片；
 * jsapi_ticket 属敏感凭据，仅在管理密钥保护下返回。
 */
import { createCapabilityRoute, createProxyGuards, type WechatRoute } from './shared'
import type { DispatchResult } from '../../../packages/runtime/src/middleware'
import { requireActiveAccount } from '../lib/account.service'
import { TOKEN_KINDS } from '../lib/constants'
import { okResult, type WechatPayload } from '../lib/response'
import { getAccessToken, getJsapiTicket, readTokenState } from '../lib/token.service'

/** 其它常用能力路由 */
export const miscRoutes: readonly WechatRoute[] = [
    createCapabilityRoute({ method: 'POST', path: '/api/:account/qrcode', capability: 'qrcode.create', guards: createProxyGuards() }),
    createCapabilityRoute({
        method: 'GET',
        path: '/api/:account/qrcode/:ticket',
        capability: 'qrcode.show',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: ['ticket'],
    }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/shorturl', capability: 'shorturl.create', guards: createProxyGuards() }),
    {
        method: 'GET',
        path: '/api/:account/ticket/jsapi',
        guards: createProxyGuards(),
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const account = await requireActiveAccount(ctx.scope.account ?? '')
            const ticket = await getJsapiTicket(account)
            return okResult(ctx.scope, { ticket }, 'wechat/ticket.jsapi')
        },
    },
    createCapabilityRoute({
        method: 'GET',
        path: '/api/:account/callback-ip',
        capability: 'system.callbackIp',
        guards: createProxyGuards(),
        paramSource: 'none',
    }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/quota/clear', capability: 'quota.clear', guards: createProxyGuards() }),
    createCapabilityRoute({
        method: 'GET',
        path: '/api/:account/autoreply',
        capability: 'autoreply.current',
        guards: createProxyGuards(),
        paramSource: 'none',
    }),
    {
        method: 'POST',
        path: '/api/:account/token/refresh',
        guards: createProxyGuards(),
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const account = await requireActiveAccount(ctx.scope.account ?? '')
            await getAccessToken(account, { force: true })
            return okResult(ctx.scope, { token: await readTokenState(account, TOKEN_KINDS.accessToken) }, 'wechat/token.refresh')
        },
    },
]
