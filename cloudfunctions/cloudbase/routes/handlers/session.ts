/**
 * 设备会话端点：A 类签名换会话、用 refreshToken 静默续期。
 * 复用约定：验签、降级拦截与准入闸门由路由级守卫承担（见 routes/guards.ts），
 * 本模块只编排业务，响应由 lib/response 统一组装。
 * 关键约束：refreshToken 必须是非空字符串；签名覆盖原始请求体，验签前不得重新序列化；
 * 验签结果只能经 requireSignatureAuth 读取，不得在此重复调用验签。
 */
import { grantPayload, readRequestUserAgent } from './shared'
import { DeviceAuthError } from '../../../../packages/device-auth/src'
import { type RouteContext } from '../../../../packages/runtime/src/core'
import { type DispatchResult, parseJsonObject } from '../../../../packages/runtime/src/middleware'
import { createSession, refreshSession } from '../../lib/deviceAuth'
import { ENDPOINT_MESSAGES } from '../../lib/messages'
import { okResult, type RoutePayload, type RouteScope } from '../../lib/response'
import { requireSignatureAuth } from '../guards'

/** 用签名换取会话令牌 */
export async function handleSession(
    ctx: RouteContext<RouteScope>,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const auth = requireSignatureAuth(ctx.scope)
    const grant = await createSession(auth.client._id, auth.client.deviceId, readRequestUserAgent(ctx.request))
    return okResult(ctx.scope, ctx.scope.action, grantPayload(grant))
}

/** 用 refreshToken 换取新会话 */
export async function handleRefresh(
    ctx: RouteContext<RouteScope>,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const body = parseJsonObject(ctx.request.rawBody)
    const refreshToken = body['refreshToken']
    if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
        throw new DeviceAuthError({ code: 'BAD_REQUEST', message: ENDPOINT_MESSAGES.missingRefreshToken, kind: 'input' })
    }
    const grant = await refreshSession(refreshToken, readRequestUserAgent(ctx.request))
    return okResult(ctx.scope, ctx.scope.action, grantPayload(grant))
}
