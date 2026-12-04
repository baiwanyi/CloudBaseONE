/**
 * 路由守卫：管理密钥校验、JSON 内容类型、账号解析、来源白名单与两级限流。
 * 复用约定：管理密钥比较委托 lib/config（常量时间），账号解析委托 account.service，
 * 令牌桶与 Bearer 解析取自 runtime/middleware。
 * 关键约束：管理面守卫顺序固定为「来源白名单 → 管理密钥 → 限流」；
 * 回调面只做账号解析与来源限流，微信签名校验在业务层完成（需要原始体与 Encrypt 字段）。
 */
import type { AuthMode, WechatScope } from './context'
import { createRateLimiter, extractBearerToken, type HttpGuard, sha256Hex } from '../../../packages/runtime/src/middleware'
import { resolveAccount, requireActiveAccount } from '../lib/account.service'
import { isAdminKeyValid, getConfig } from '../lib/config'
import { ADMIN_BURST, ADMIN_QPS, CALLBACK_BURST, CALLBACK_QPS } from '../lib/constants'
import { isIpAllowed } from '../lib/ip'
import { MESSAGES } from '../lib/messages'
import { WechatRequestError } from '../lib/response'
import { parseAccountPath } from '../lib/route-path'

/** 令牌桶单例：管理面与回调面按前缀区分键，互不挤占配额 */
const limiter = createRateLimiter({
    limited: (retryAfterSeconds: number): Error => new WechatRequestError(
        429,
        'RATE_LIMITED',
        MESSAGES.rateLimited,
        true,
        retryAfterSeconds,
    ),
})

/** 来源白名单守卫：规则为空时放行，有规则但来源缺失时拒绝 */
export function createCidrGuard(kind: 'admin' | 'callback'): HttpGuard<WechatScope> {
    return (_request, scope): void => {
        const config = getConfig()
        const rules = kind === 'admin' ? config.allowedCidrs : config.callbackAllowedCidrs
        if (!isIpAllowed(scope.clientIp, rules)) {
            throw new WechatRequestError(403, 'AUTH_FORBIDDEN', '来源不在白名单')
        }
    }
}

/** 管理密钥守卫：Bearer 常量时间校验，通过后回填鉴权方式与密钥摘要前缀 */
export function createAdminGuard(): HttpGuard<WechatScope> {
    return (request, scope): void => {
        const token = extractBearerToken(request.headers['authorization'] ?? '')
        if (token === null) throw new WechatRequestError(401, 'AUTH_INVALID', MESSAGES.authMissing)
        if (!isAdminKeyValid(token)) throw new WechatRequestError(401, 'AUTH_INVALID', MESSAGES.authInvalid)
        scope.authMode = 'admin'
        scope.keyId = sha256Hex(token).slice(0, 8)
    }
}

/** JSON 内容类型守卫：写操作必须声明 application/json，避免表单与文本体混入 */
export function createJsonGuard(): HttpGuard<WechatScope> {
    return (request): void => {
        if (request.method !== 'POST' && request.method !== 'PATCH' && request.method !== 'PUT') return
        if (!(request.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            throw new WechatRequestError(415, 'CONTENT_TYPE_INVALID', MESSAGES.contentTypeInvalid)
        }
    }
}

/** 账号解析守卫：从路径取别名或 AppID，回填作用域；requireActive 时拒绝停用账号 */
export function createAccountGuard(options: {
    readonly requireActive: boolean
    readonly authMode: AuthMode
}): HttpGuard<WechatScope> {
    return async (request, scope): Promise<void> => {
        const parsed = parseAccountPath(request.path)
        if (parsed === null) throw new WechatRequestError(404, 'NOT_FOUND', MESSAGES.notFound)
        const account = options.requireActive
            ? await requireActiveAccount(parsed.account)
            : await resolveAccount(parsed.account)
        if (account === null) throw new WechatRequestError(404, 'ACCOUNT_NOT_FOUND', MESSAGES.accountNotFound)
        scope.account = account.alias
        scope.appid = account.appid
        scope.authMode = options.authMode
        scope.action = `wechat/${options.authMode}`
    }
}

/** 管理面限流：按密钥摘要分桶，未鉴权请求回落到来源 IP */
export function createAdminRateGuard(): HttpGuard<WechatScope> {
    return (_request, scope): void => {
        limiter.take(`admin:${scope.keyId ?? scope.clientIp ?? 'unknown'}`, ADMIN_QPS, ADMIN_BURST)
    }
}

/** 回调面限流：按来源 IP 分桶，防止单点刷回调 */
export function createCallbackRateGuard(): HttpGuard<WechatScope> {
    return (_request, scope): void => {
        limiter.take(`callback:${scope.clientIp ?? 'unknown'}`, CALLBACK_QPS, CALLBACK_BURST)
    }
}
