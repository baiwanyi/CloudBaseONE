/**
 * 设备管理端点：登出当前会话、列出本组设备、吊销指定设备。
 * 复用约定：Bearer 会话校验委托 shared.ts，设备能力来自 lib/deviceAuth，响应由 lib/response 统一组装。
 * 关键约束：吊销目标必须属于当前设备组，按主键精确读取归属而不遍历设备列表；
 * 写操作（登出、吊销）在档案读取降级时一律拒绝，列表查询属只读可放行；
 * 列表游标为下一页起始偏移，路径参数已由路由器统一解码，设备 ID 不写入日志。
 */
import { readVerifiedSession } from './shared'
import { DeviceAuthError } from '../../../../packages/device-auth/src'
import { type CloudFunctionRequest, type DispatchResult, parseLimitParam, parsePositiveIntParam } from '../../../../packages/runtime/src/middleware'
import { assertNotDegraded, disableClient, listDevices, readClient, revokeSession } from '../../lib/deviceAuth'
import { ENDPOINT_MESSAGES } from '../../lib/messages'
import { okResult, type RoutePayload, type RouteScope } from '../../lib/response'

/** 登出当前会话 */
export async function handleLogout(
    request: CloudFunctionRequest,
    scope: RouteScope,
    action: string,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const auth = await readVerifiedSession(request, scope)
    assertNotDegraded(auth)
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
    const offset = cursor === null ? 0 : cursor
    const devices = await listDevices(auth.client.group, limit, offset)
    return okResult(scope, action, {
        devices: devices.map((device) => ({
            clientId: device.clientId,
            deviceName: device.deviceName,
            status: device.status,
            lastSeenAt: device.lastSeenAt,
            activeSessions: device.activeSessions,
        })),
        cursor: devices.length > 0 ? offset + devices.length : null,
    })
}

/** 吊销当前设备组内指定设备 */
export async function handleRevokeDevice(
    request: CloudFunctionRequest,
    scope: RouteScope,
    action: string,
    targetId: string,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const auth = await readVerifiedSession(request, scope)
    assertNotDegraded(auth)
    if (targetId.length === 0) {
        throw new DeviceAuthError({ code: 'BAD_REQUEST', message: ENDPOINT_MESSAGES.missingClientId, kind: 'input' })
    }
    const target = await readClient(targetId)
    if (target === null || target.group !== auth.client.group) {
        throw new DeviceAuthError({ code: 'AUTH_FORBIDDEN', message: ENDPOINT_MESSAGES.clientNotInGroup, kind: 'authz' })
    }
    await disableClient(targetId)
    return okResult(scope, action, { revokedClientId: targetId })
}
