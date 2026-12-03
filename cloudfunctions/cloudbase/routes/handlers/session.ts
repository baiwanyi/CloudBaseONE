/**
 * 设备会话端点：A 类签名换会话、用 refreshToken 静默续期。
 * 复用约定：签名头解析与授予响应委托 shared.ts，验签与会话能力来自 lib/deviceAuth，
 * 响应由 lib/response 统一组装；验签成功后按设备 qps/burst 限流，鉴权失败计入来源 IP 失败窗口。
 * 关键约束：refreshToken 必须是非空字符串；签名覆盖原始请求体，验签前不得重新序列化；
 * 限流错误不得再计入失败窗口，否则 429 会反向加剧 IP 锁定。
 */
import { grantPayload, readRequestUserAgent, readSignatureHeaders } from './shared'
import { DeviceAuthError } from '../../../../packages/device-auth/src'
import { type CloudFunctionRequest, type DispatchResult, parseJsonObject } from '../../../../packages/runtime/src/middleware'
import { assertNotDegraded, createSession, refreshSession, verifySignatureRequest } from '../../lib/deviceAuth'
import { guardAfterAuthFailure, guardClientRate } from '../../lib/ipGuard'
import { ENDPOINT_MESSAGES } from '../../lib/messages'
import { okResult, type RoutePayload, type RouteScope } from '../../lib/response'

/** 用签名换取会话令牌 */
export async function handleSession(
    request: CloudFunctionRequest,
    scope: RouteScope,
    action: string,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const headers = readSignatureHeaders(request.headers)
    try {
        const auth = await verifySignatureRequest({
            ...headers,
            rawBody: request.rawBody,
            clientIp: scope.clientIp,
        })
        assertNotDegraded(auth)
        guardClientRate(auth.client)
        scope.clientId = auth.client._id
        const grant = await createSession(auth.client._id, auth.client.deviceId, readRequestUserAgent(request))
        return okResult(scope, action, grantPayload(grant))
    } catch (error) {
        if (!(error instanceof DeviceAuthError && error.code === 'RATE_LIMITED')) {
            guardAfterAuthFailure(scope.clientIp)
        }
        throw error
    }
}

/** 用 refreshToken 换取新会话 */
export async function handleRefresh(
    request: CloudFunctionRequest,
    scope: RouteScope,
    action: string,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const headers = readSignatureHeaders(request.headers)
    const body = parseJsonObject(request.rawBody)
    const refreshToken = body['refreshToken']
    if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
        throw new DeviceAuthError({ code: 'BAD_REQUEST', message: ENDPOINT_MESSAGES.missingRefreshToken, kind: 'input' })
    }
    try {
        const auth = await verifySignatureRequest({
            ...headers,
            rawBody: request.rawBody,
            clientIp: scope.clientIp,
        })
        assertNotDegraded(auth)
        guardClientRate(auth.client)
        scope.clientId = auth.client._id
        const grant = await refreshSession(refreshToken, readRequestUserAgent(request))
        return okResult(scope, action, grantPayload(grant))
    } catch (error) {
        if (!(error instanceof DeviceAuthError && error.code === 'RATE_LIMITED')) {
            guardAfterAuthFailure(scope.clientIp)
        }
        throw error
    }
}
