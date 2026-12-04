/**
 * 设备配对端点：用一次性配对码换取设备凭据。
 * 复用约定：来源准入与方法白名单由路由级守卫承担，来源 IP 由全局管道解析，
 * 配对前置准入走 lib/ipGuard，配对能力来自 lib/deviceAuth，响应由 lib/response 统一组装。
 * 关键约束：配对码只显示一次；入口准入需要配对码摘要作为计数维度，故先解析请求体
 * （体积与 JSON 形状已在解析层限制）再限频；clientSecret 仅本次响应返回。
 */
import type { CloudbaseScope } from '../../middleware'
import { DeviceAuthError } from '../../../../packages/device-auth/src'
import { type RouteContext } from '../../../../packages/runtime/src/core'
import { digestPrefix, type DispatchResult, parseJsonObject, sha256Hex } from '../../../../packages/runtime/src/middleware'
import { pairDevice } from '../../lib/deviceAuth'
import { guardPairingAttempt } from '../../lib/ipGuard'
import { ENDPOINT_MESSAGES } from '../../lib/messages'
import { okResult, type RoutePayload } from '../../lib/response'

/** 处理设备配对 */
export async function handlePair(
    ctx: RouteContext<CloudbaseScope>,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const body = parseJsonObject(ctx.request.rawBody)
    const pairingCode = body['pairingCode']
    const deviceName = body['deviceName']
    if (typeof pairingCode !== 'string' || typeof deviceName !== 'string') {
        throw new DeviceAuthError({ code: 'BAD_REQUEST', message: ENDPOINT_MESSAGES.pairingFields, kind: 'input' })
    }
    await guardPairingAttempt(ctx.scope.clientIp, digestPrefix(sha256Hex(pairingCode)))
    const result = await pairDevice(pairingCode, deviceName)
    ctx.scope.clientId = result.clientId
    return okResult(ctx.scope, ctx.scope.action, {
        clientId: result.clientId,
        clientSecret: result.clientSecret,
        accountHints: [...result.accountHints],
    })
}
