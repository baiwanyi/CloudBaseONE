/**
 * 设备鉴权路由声明：对外提供配对、会话、续期、登出与设备管理端点。
 * 复用约定：来源 IP、方法白名单、鉴权与准入闸门全部以路由级守卫声明（见 routes/guards.ts），
 * 业务编排落在 handlers/，响应包络与错误归一复用 lib/response。
 * 关键约束：守卫顺序固定为「来源 IP → 来源准入 → 方法 → 鉴权」，方法校验先于动作赋值，保证 405 响应的
 * action 仍为初值；响应只含白名单字段，不回显密钥、环境 ID、请求头、堆栈或客户端 IP 明文。
 */
import { createAccessControlGuard, createClientIpGuard, createMethodGuard, createSessionGuard, createSignatureGuard } from './guards'
import { handleDevices, handleLogout, handleRevokeDevice } from './handlers/device'
import { handlePair } from './handlers/pair'
import { handleRefresh, handleSession } from './handlers/session'
import type { RoutePayload, RouteScope } from '../lib/response'
import { SELF_SERVICE_ACTIONS } from '../../../packages/device-auth/src/constants'
import { type RouteContext, type RouteDefinition } from '../../../packages/runtime/src/core'
import { type DispatchResult, type HttpGuard } from '../../../packages/runtime/src/middleware'
import { ENDPOINTS } from '../lib/endpoints'
import { ENDPOINT_MESSAGES } from '../lib/messages'

/** 设备鉴权在 `/cloudbase` 之下的挂载点 */
const DEVICE_ROOT = '/device'

/** 响应包络 */
type DeviceAuthPayload = RoutePayload<Record<string, unknown>>

/** 端点处理器：入参为路由上下文，来源 IP、方法与鉴权结果均已由守卫回填 */
type DeviceEndpoint = (ctx: RouteContext<RouteScope>) => Promise<DispatchResult<DeviceAuthPayload>>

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

/** 构造设备端点路由：守卫链负责来源 IP、方法与鉴权，handler 只做业务编排 */
function createDeviceRoute(
    endpoint: string,
    allowed: readonly string[],
    action: string,
    authGuards: readonly HttpGuard<RouteScope>[],
    run: DeviceEndpoint,
): RouteDefinition<RouteScope, DeviceAuthPayload> {
    return {
        method: '*',
        path: `${DEVICE_ROOT}${endpoint}`,
        guards: [createClientIpGuard(), createAccessControlGuard(), createMethodGuard(action, allowed, methodMessageOf), ...authGuards],
        handler: run,
    }
}

/** 吊销指定设备：路径段归属动作为 device.auth/device/revoke */
const revokeDeviceRoute: RouteDefinition<RouteScope, DeviceAuthPayload> = {
    method: '*',
    path: `${DEVICE_ROOT}${ENDPOINTS.devicesPrefix}*`,
    guards: [
        createClientIpGuard(),
        createAccessControlGuard(),
        createMethodGuard(SELF_SERVICE_ACTIONS.revokeDevice, ['DELETE'], methodMessageOf),
        createSessionGuard(SELF_SERVICE_ACTIONS.revokeDevice, true),
    ],
    // 通配段参数已由路由器统一解码，处理器内部直接取 params.rest，不再从原始路径切分后二次解码
    handler: handleRevokeDevice,
}

/** 设备鉴权路由声明 */
export const deviceRoutes: readonly RouteDefinition<RouteScope, DeviceAuthPayload>[] = [
    createDeviceRoute(ENDPOINTS.pair, ['POST'], 'device.auth/pair', [], handlePair),
    createDeviceRoute(
        ENDPOINTS.session,
        ['POST'],
        SELF_SERVICE_ACTIONS.session,
        [createSignatureGuard(SELF_SERVICE_ACTIONS.session, true)],
        handleSession,
    ),
    createDeviceRoute(
        ENDPOINTS.refresh,
        ['POST'],
        SELF_SERVICE_ACTIONS.refresh,
        [createSignatureGuard(SELF_SERVICE_ACTIONS.refresh, true)],
        handleRefresh,
    ),
    createDeviceRoute(
        ENDPOINTS.logout,
        ['POST'],
        SELF_SERVICE_ACTIONS.logout,
        [createSessionGuard(SELF_SERVICE_ACTIONS.logout, true)],
        handleLogout,
    ),
    createDeviceRoute(
        ENDPOINTS.devices,
        ['GET'],
        SELF_SERVICE_ACTIONS.devices,
        [createSessionGuard(SELF_SERVICE_ACTIONS.devices, false)],
        handleDevices,
    ),
    revokeDeviceRoute,
]
