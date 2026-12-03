/**
 * 设备鉴权路由声明：对外提供配对、会话、续期、登出与设备管理端点。
 * 复用约定：路径与方法白名单在本文件声明，业务编排落在 handlers/，响应包络与错误归一复用 lib/response；
 * 来源 IP 在进入处理器前解析并回填作用域，方法白名单不匹配由中间件抛 405。
 * 关键约束：方法校验必须先于 action 赋值，保证 405 响应中的 action 仍为初值；
 * 响应只含白名单字段，不回显密钥、环境 ID、请求头、堆栈或客户端 IP 明文。
 */
import { handleDevices, handleLogout, handleRevokeDevice } from './handlers/device'
import { handlePair } from './handlers/pair'
import { handleRefresh, handleSession } from './handlers/session'
import type { RoutePayload, RouteScope } from '../lib/response'
import { type RouteContext, type RouteDefinition } from '../../../packages/runtime/src/core'
import {
    assertMethodAllowed,
    type CloudFunctionRequest,
    type DispatchResult,
} from '../../../packages/runtime/src/middleware'
import { getConfig } from '../lib/config'
import { ENDPOINTS } from '../lib/endpoints'
import { resolveClientIp } from '../lib/ipGuard'
import { ENDPOINT_MESSAGES } from '../lib/messages'

/** 设备鉴权在 `/cloudbase` 之下的挂载点 */
const DEVICE_ROOT = '/device'

/** 未识别动作名：方法校验失败时保留在作用域里，保证 405 响应的 action 与迁移前一致 */
const UNKNOWN_ACTION = 'device.auth/unknown'

/** 响应包络 */
type DeviceAuthPayload = RoutePayload<Record<string, unknown>>

/** 端点处理器：入参为已归一的请求、作用域与动作名 */
type DeviceEndpoint = (
    request: CloudFunctionRequest,
    scope: RouteScope,
    action: string,
) => Promise<DispatchResult<DeviceAuthPayload>>

/** 按请求方法选择 405 文案：保持与迁移前逐端点一致 */
function methodMessageOf(method: string): string {
    if (method === 'GET') {
        return ENDPOINT_MESSAGES.methodGet
    }
    if (method === 'DELETE') {
        return ENDPOINT_MESSAGES.methodDelete
    }
    return ENDPOINT_MESSAGES.methodPost
}

/** 构造设备端点路由：解析来源 IP → 断言方法 → 写入动作名 → 交给处理器 */
function createDeviceRoute(
    endpoint: string,
    allowed: readonly string[],
    action: string,
    run: DeviceEndpoint,
): RouteDefinition<RouteScope, DeviceAuthPayload> {
    return {
        method: '*',
        path: `${DEVICE_ROOT}${endpoint}`,
        handler: async (ctx: RouteContext<RouteScope>): Promise<DispatchResult<DeviceAuthPayload>> => {
            ctx.scope.clientIp = resolveClientIp(ctx.request.event, getConfig())
            // 方法校验先于动作赋值：405 响应的 action 必须仍为未识别值，与迁移前一致
            ctx.scope.action = UNKNOWN_ACTION
            assertMethodAllowed(ctx.request.method, allowed, methodMessageOf(ctx.request.method))
            ctx.scope.action = action
            return run(ctx.request, ctx.scope, action)
        },
    }
}

/** 吊销指定设备：路径段归属动作为 device.auth/device/revoke */
const revokeDeviceRoute: RouteDefinition<RouteScope, DeviceAuthPayload> = {
    method: '*',
    path: `${DEVICE_ROOT}${ENDPOINTS.devicesPrefix}*`,
    handler: async (ctx: RouteContext<RouteScope>): Promise<DispatchResult<DeviceAuthPayload>> => {
        ctx.scope.clientIp = resolveClientIp(ctx.request.event, getConfig())
        // 方法校验先于动作赋值：405 响应的 action 必须仍为未识别值，与迁移前一致
        ctx.scope.action = UNKNOWN_ACTION
        assertMethodAllowed(ctx.request.method, ['DELETE'], methodMessageOf(ctx.request.method))
        ctx.scope.action = 'device.auth/device/revoke'
        const relativePath = ctx.request.path.slice(DEVICE_ROOT.length)
        return handleRevokeDevice(ctx.request, ctx.scope, ctx.scope.action, relativePath)
    },
}

/** 设备鉴权路由声明 */
export const deviceRoutes: readonly RouteDefinition<RouteScope, DeviceAuthPayload>[] = [
    createDeviceRoute(ENDPOINTS.pair, ['POST'], 'device.auth/pair', handlePair),
    createDeviceRoute(ENDPOINTS.session, ['POST'], 'device.auth/session', handleSession),
    createDeviceRoute(ENDPOINTS.refresh, ['POST'], 'device.auth/refresh', handleRefresh),
    createDeviceRoute(ENDPOINTS.logout, ['POST'], 'device.auth/logout', handleLogout),
    createDeviceRoute(ENDPOINTS.devices, ['GET'], 'device.auth/devices', handleDevices),
    revokeDeviceRoute,
]
