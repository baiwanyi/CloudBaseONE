/**
 * 会话鉴权守卫：Bearer 解析、B 类会话校验、鉴权失败后的 IP 阶段二与 owner 角色判定。
 * 复用约定：Bearer 语法由 middleware 解析，会话校验复用 lib/deviceAuth，IP 闸门复用 lib/ipPolicy；
 * 本模块只把缺凭据、鉴权失败与越权归一为对应业务错误码。
 * 关键约束：鉴权失败必须先过 IP 阶段二再抛原错误，否则扫描与暴破无法累计封禁；
 * 已认证流量不会进入失败闸门，角色校验只对 owner 端点生效。
 */
import { verifySessionRequest } from './deviceAuth'
import { ProxyError, authForbidden, toProxyError } from './errors'
import { guardAfterAuthFailure } from './ipPolicy'
import { logAlert } from './logger'
import { MSG } from './messageTexts'
import type { AuthContext } from '../../../packages/wechat-auth/src'
import type { SessionAuthContext } from '../types'
import type { RequestScope } from './requestScope'
import { extractBearerToken } from '../../../packages/runtime/src/middleware'

/** 读取 Bearer 令牌：语法解析由中间件承担，这里只把「缺失」与「畸形」映射为业务错误 */
function readBearerToken(headers: Record<string, string>): string {
    const authorization = headers['authorization']
    if (authorization === undefined) {
        throw new ProxyError({ code: 'AUTH_INVALID', message: MSG.common.missingAuthorization })
    }
    const token = extractBearerToken(authorization)
    if (token === null) {
        throw new ProxyError({ code: 'AUTH_INVALID', message: MSG.common.badAuthorization })
    }
    return token
}

/** 鉴权失败后调用 IP 阶段二：命中黑名单或触发硬封时抛 403，否则抛出原鉴权失败 */
async function applyAuthFailureGate(scope: RequestScope, error: unknown, isPairing: boolean): Promise<never> {
    if (error instanceof ProxyError && error.kind !== 'auth' && error.kind !== 'authz') {
        throw error
    }
    const kind = isPairing ? 'pairing' : 'signature'
    await guardAfterAuthFailure(scope.clientIp, kind)
    throw toProxyError(error)
}

/** B 类会话鉴权：失败时进入 IP 阶段二 */
export async function verifySession(
    scope: RequestScope,
    headers: Record<string, string>,
    action: string | null,
    account: string | null,
): Promise<SessionAuthContext> {
    try {
        const token = readBearerToken(headers)
        const auth = await verifySessionRequest({ sessionToken: token, action, account })
        scope.clientId = auth.client._id
        if (auth.isConfigIllegal) {
            await logAlert(scope.requestId, MSG.alert.wildcard(auth.client._id), {
                clientId: auth.client._id,
                clientIp: scope.clientIp,
            })
        }
        return auth
    } catch (error) {
        return applyAuthFailureGate(scope, error, false)
    }
}

/** 校验 owner 角色：访问控制端点只允许同组 owner 调用 */
export function assertOwner(auth: AuthContext): void {
    if (auth.client.role !== 'owner') {
        throw authForbidden(MSG.common.ownerOnly)
    }
}
