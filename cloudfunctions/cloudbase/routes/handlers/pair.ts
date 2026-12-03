/**
 * 设备配对端点：用一次性配对码换取设备凭据。
 * 复用约定：配对前置限流走 lib/ipGuard，配对能力来自 lib/deviceAuth，响应由 lib/response 统一组装。
 * 关键约束：配对码只显示一次；配对失败同样计入来源 IP 的失败窗口；clientSecret 仅本次响应返回。
 */
import { type CloudFunctionRequest, type DispatchResult, parseJsonObject } from '../../../../packages/runtime/src/middleware'
import { DeviceAuthError } from '../../../../packages/wechat-auth/src'
import { pairDevice } from '../../lib/deviceAuth'
import { guardAfterAuthFailure, guardPairingAttempt } from '../../lib/ipGuard'
import { ENDPOINT_MESSAGES } from '../../lib/messages'
import { okResult, type RoutePayload, type RouteScope } from '../../lib/response'

/** 处理设备配对 */
export async function handlePair(
    request: CloudFunctionRequest,
    scope: RouteScope,
    action: string,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    guardPairingAttempt(scope.clientIp)
    const body = parseJsonObject(request.rawBody)
    const pairingCode = body['pairingCode']
    const deviceName = body['deviceName']
    if (typeof pairingCode !== 'string' || typeof deviceName !== 'string') {
        throw new DeviceAuthError({ code: 'BAD_REQUEST', message: ENDPOINT_MESSAGES.pairingFields, kind: 'input' })
    }
    try {
        const result = await pairDevice(pairingCode, deviceName)
        scope.clientId = result.clientId
        return okResult(scope, action, {
            clientId: result.clientId,
            clientSecret: result.clientSecret,
            accountHints: [...result.accountHints],
        })
    } catch (error) {
        guardAfterAuthFailure(scope.clientIp)
        throw error
    }
}
