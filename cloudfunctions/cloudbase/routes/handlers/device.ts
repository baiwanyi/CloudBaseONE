/**
 * 设备管理端点：登出当前会话、列出本组设备、吊销指定设备。
 * 复用约定：Bearer 会话校验委托 shared.ts，设备能力来自 lib/deviceAuth，响应由 lib/response 统一组装。
 * 关键约束：吊销目标必须属于当前设备组；组内设备超过单页上限时按游标翻页查找，
 * 不能只看第一页就判定目标不存在；路径段解码后的设备 ID 不写入日志。
 */
import { readVerifiedSession } from './shared'
import { DeviceAuthError } from '../../../../packages/device-auth/src'
import { type CloudFunctionRequest, type DispatchResult, parseLimitParam, parsePositiveIntParam } from '../../../../packages/runtime/src/middleware'
import { disableClient, listDevices, revokeSession } from '../../lib/deviceAuth'
import { ENDPOINTS } from '../../lib/endpoints'
import { ENDPOINT_MESSAGES } from '../../lib/messages'
import { okResult, type RoutePayload, type RouteScope } from '../../lib/response'

/** 登出当前会话 */
export async function handleLogout(
    request: CloudFunctionRequest,
    scope: RouteScope,
    action: string,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const auth = await readVerifiedSession(request, scope)
    await revokeSession(auth.session._id)
    return okResult(scope, action, { revoked: true })
}

/** 列出本组设备 */
export async function handleDevices(
    request: CloudFunctionRequest,
    scope: RouteScope,
    action: string,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const auth = await readVerifiedSession(request, scope)
    const limit = parseLimitParam(request.query['limit'], 20, 100)
    const cursor = parsePositiveIntParam(request.query['cursor'], 'cursor')
    const devices = await listDevices(auth.client.group, limit, cursor)
    return okResult(scope, action, {
        devices: devices.map((device) => ({
            clientId: device.clientId,
            deviceName: device.deviceName,
            status: device.status,
            lastSeenAt: device.lastSeenAt,
            activeSessions: device.activeSessions,
        })),
        cursor: devices.length > 0 ? (devices[devices.length - 1]?.lastSeenAt ?? null) : null,
    })
}

/** 吊销当前设备组内指定设备 */
export async function handleRevokeDevice(
    request: CloudFunctionRequest,
    scope: RouteScope,
    action: string,
    path: string,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const auth = await readVerifiedSession(request, scope)
    const targetId = decodeURIComponent(path.slice(ENDPOINTS.devicesPrefix.length))
    if (targetId.length === 0) {
        throw new DeviceAuthError({ code: 'BAD_REQUEST', message: ENDPOINT_MESSAGES.missingClientId, kind: 'input' })
    }
    let cursor: number | null = null
    let isMember: boolean
    for (;;) {
        const page = await listDevices(auth.client.group, 100, cursor)
        isMember = page.some((device) => device.clientId === targetId)
        if (isMember || page.length === 0) break
        const nextCursor = page[page.length - 1]?.lastSeenAt ?? null
        if (nextCursor === null) break
        cursor = nextCursor
    }
    if (!isMember) {
        throw new DeviceAuthError({ code: 'AUTH_FORBIDDEN', message: ENDPOINT_MESSAGES.clientNotInGroup, kind: 'authz' })
    }
    await disableClient(targetId)
    return okResult(scope, action, { revokedClientId: targetId })
}
