/**
 * 令牌管理路由：查询凭据状态与强制刷新，永不返回令牌明文。
 * 复用约定：状态读取与刷新委托 token.service；账号解析委托 account.service。
 * 关键约束：只返回到期时间、是否陈旧、失败次数与是否存在；刷新失败按微信域错误归一。
 */
import { readBody, readStringField, type WechatRoute } from './shared'
import type { DispatchResult, HttpGuard } from '../../../packages/runtime/src/middleware'
import { resolveAccount } from '../lib/account.service'
import { TOKEN_KINDS, type TokenKind } from '../lib/constants'
import { MESSAGES } from '../lib/messages'
import { okResult, type WechatPayload, WechatRequestError } from '../lib/response'
import { getAccessToken, getJsapiTicket, readTokenState } from '../lib/token.service'
import { createAccountGuard, createAdminGuard, createAdminRateGuard, createCidrGuard, createJsonGuard, type WechatScope } from '../middleware'

/** 管理面守卫 */
const adminGuards: readonly HttpGuard<WechatScope>[] = [
    createCidrGuard('admin'),
    createJsonGuard(),
    createAdminGuard(),
    createAdminRateGuard(),
    createAccountGuard({ requireActive: false, authMode: 'admin' }),
]

/** 解析令牌类型：只接受 access_token 与 jsapi_ticket */
function readKind(raw: string | undefined): TokenKind {
    if (raw === TOKEN_KINDS.jsapiTicket) return TOKEN_KINDS.jsapiTicket
    return TOKEN_KINDS.accessToken
}

/** 令牌管理路由 */
export const adminTokenRoutes: readonly WechatRoute[] = [
    {
        method: 'GET',
        path: '/admin/tokens/:account',
        guards: adminGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const account = await resolveAccount(ctx.scope.account ?? '')
            if (account === null) throw new WechatRequestError(404, 'ACCOUNT_NOT_FOUND', MESSAGES.accountNotFound)
            const state = await readTokenState(account, readKind(ctx.request.query['kind']))
            return okResult(ctx.scope, { token: state }, 'wechat/admin/tokens.get')
        },
    },
    {
        method: 'POST',
        path: '/admin/tokens/:account/refresh',
        guards: adminGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const account = await resolveAccount(ctx.scope.account ?? '')
            if (account === null) throw new WechatRequestError(404, 'ACCOUNT_NOT_FOUND', MESSAGES.accountNotFound)
            const body = readBody(ctx.request)
            const kind = readKind(readStringField(body, 'kind') ?? ctx.request.query['kind'])
            if (kind === TOKEN_KINDS.jsapiTicket) {
                await getJsapiTicket(account, { force: true })
            } else {
                await getAccessToken(account, { force: true })
            }
            return okResult(ctx.scope, { token: await readTokenState(account, kind) }, 'wechat/admin/tokens.refresh')
        },
    },
]
