/**
 * 设备会话端点：A 类签名换会话、用 refreshToken 静默续期。
 * 复用约定：签名头解析与授予响应委托 shared.ts，验签与会话能力来自 lib/deviceAuth，
 * 响应由 lib/response 统一组装；验签成功后过设备访问闸门（qps/burst 与日配额）。
 * 关键约束：refreshToken 必须是非空字符串；签名覆盖原始请求体，验签前不得重新序列化；
 * 签名失败锁定由 device-auth 按 clientId + IP 维度承担，本层不重复计数。
 */
import { grantPayload, readRequestUserAgent, readSignatureHeaders } from './shared'
import { DeviceAuthError } from '../../../../packages/device-auth/src'
import { type CloudFunctionRequest, type DispatchResult, parseJsonObject } from '../../../../packages/runtime/src/middleware'
import { assertNotDegraded, createSession, refreshSession, verifySignatureRequest } from '../../lib/deviceAuth'
import { ENDPOINT_MESSAGES } from '../../lib/messages'
import { guardDeviceAccess } from '../../lib/quotaGuard'
import { okResult, type RoutePayload, type RouteScope } from '../../lib/response'

/** 用签名换取会话令牌 */
export async function handleSession(
    request: CloudFunctionRequest,
    scope: RouteScope,
    action: string,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const headers = readSignatureHeaders(request.headers)
    const auth = await verifySignatureRequest({
        ...headers,
        rawBody: request.rawBody,
        clientIp: scope.clientIp,
    })
    assertNotDegraded(auth)
    await guardDeviceAccess(auth.client, action)
    scope.clientId = auth.client._id
    const grant = await createSession(auth.client._id, auth.client.deviceId, readRequestUserAgent(request))
    return okResult(scope, action, grantPayload(grant))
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
    const auth = await verifySignatureRequest({
        ...headers,
        rawBody: request.rawBody,
        clientIp: scope.clientIp,
    })
    assertNotDegraded(auth)
    await guardDeviceAccess(auth.client, action)
    scope.clientId = auth.client._id
    const grant = await refreshSession(refreshToken, readRequestUserAgent(request))
    return okResult(scope, action, grantPayload(grant))
}
