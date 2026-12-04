/**
 * 设备管理端点：登出当前会话、列出本组设备、吊销指定设备。
 * 复用约定：会话校验、降级拦截与准入闸门由路由级守卫承担，本模块只编排业务；
 * 响应由 lib/response 统一组装，鉴权结果经 middleware 的读取函数取得。
 * 关键约束：吊销目标必须属于当前设备组，按主键精确读取归属而不遍历设备列表；
 * 写操作（登出、吊销）在档案读取降级时由守卫统一拒绝，列表查询属只读可放行；
 * 列表游标为下一页起始偏移，路径参数已由路由器统一解码，设备 ID 不写入日志。
 */
import type { CloudbaseScope } from '../../middleware'
import { DeviceAuthError } from '../../../../packages/device-auth/src'
import { type RouteContext } from '../../../../packages/runtime/src/core'
import { type DispatchResult, parseLimitParam, parsePositiveIntParam } from '../../../../packages/runtime/src/middleware'
import { disableClient, listDevices, readClient, revokeSession } from '../../lib/deviceAuth'
import { ENDPOINT_MESSAGES } from '../../lib/messages'
import { okResult, type RoutePayload } from '../../lib/response'
import { requireSessionAuth } from '../../middleware'

/** 登出当前会话 */
export async function handleLogout(
    ctx: RouteContext<CloudbaseScope>,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const auth = requireSessionAuth(ctx.scope)
    await revokeSession(auth.session._id)
    return okResult(ctx.scope, ctx.scope.action, { revoked: true })
}

/** 列出本组设备 */
export async function handleDevices(
    ctx: RouteContext<CloudbaseScope>,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const auth = requireSessionAuth(ctx.scope)
    const limit = parseLimitParam(ctx.request.query['limit'], 20, 100)
    const cursor = parsePositiveIntParam(ctx.request.query['cursor'], 'cursor')
    const offset = cursor === null ? 0 : cursor
    const devices = await listDevices(auth.client.group, limit, offset)
    return okResult(ctx.scope, ctx.scope.action, {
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
    ctx: RouteContext<CloudbaseScope>,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const auth = requireSessionAuth(ctx.scope)
    const targetId = ctx.params['rest'] ?? ''
    if (targetId.length === 0) {
        throw new DeviceAuthError({ code: 'BAD_REQUEST', message: ENDPOINT_MESSAGES.missingClientId, kind: 'input' })
    }
    const target = await readClient(targetId)
    if (target === null || target.group !== auth.client.group) {
        throw new DeviceAuthError({ code: 'AUTH_FORBIDDEN', message: ENDPOINT_MESSAGES.clientNotInGroup, kind: 'authz' })
    }
    await disableClient(targetId)
    return okResult(ctx.scope, ctx.scope.action, { revokedClientId: targetId })
}
