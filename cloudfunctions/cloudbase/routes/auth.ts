/**
 * 设备鉴权路由声明：对外提供配对、会话、续期、登出与设备管理端点。
 * 复用约定：来源准入、方法白名单与鉴权以路由级守卫声明（见 middleware/guards），
 * 来源 IP 由全局管道解析，业务编排落在 handlers/，响应包络复用 lib/response。
 * 关键约束：守卫顺序固定为「来源准入 → 方法 → 鉴权」，方法校验先于动作赋值，
 * 保证 405 响应的 action 仍为初值；响应只含白名单字段，不回显密钥、环境 ID、堆栈或客户端 IP 明文。
 */
import { handleDevices, handleLogout, handleRevokeDevice } from './handlers/device'
import { handlePair } from './handlers/pair'
import { handleRefresh, handleSession } from './handlers/session'
import type { RoutePayload } from '../lib/response'
import type { CloudbaseScope } from '../middleware'
import { SELF_SERVICE_ACTIONS } from '../../../packages/device-auth/src/constants'
import { type RouteContext, type RouteDefinition } from '../../../packages/runtime/src/core'
import { type DispatchResult, type HttpGuard } from '../../../packages/runtime/src/middleware'
import { ENDPOINTS } from '../lib/endpoints'
import { ENDPOINT_MESSAGES } from '../lib/messages'
import {
    createAccessControlGuard,
    createMethodGuard,
    createSessionGuard,
    createSignatureGuard,
} from '../middleware'

/** 设备鉴权在 `/cloudbase` 之下的挂载点 */
const DEVICE_ROOT = '/device'

/** 响应包络 */
type DeviceAuthPayload = RoutePayload<Record<string, unknown>>

/** 端点处理器：入参为路由上下文，来源 IP、方法与鉴权结果均已由守卫回填 */
type DeviceEndpoint = (ctx: RouteContext<CloudbaseScope>) => Promise<DispatchResult<DeviceAuthPayload>>

/** 按允许方法选择 405 文案：提示客户端应使用的方法，而非被拒绝的方法 */
function methodMessageOf(allowed: readonly string[]): string {
    if (allowed.includes('GET')) return ENDPOINT_MESSAGES.methodGet
    if (allowed.includes('DELETE')) return ENDPOINT_MESSAGES.methodDelete
    return ENDPOINT_MESSAGES.methodPost
}

/** 构造设备端点路由：守卫链负责来源准入、方法与鉴权，handler 只做业务编排 */
function createDeviceRoute(
    endpoint: string,
    allowed: readonly string[],
    action: string,
    authGuards: readonly HttpGuard<CloudbaseScope>[],
    run: DeviceEndpoint,
): RouteDefinition<CloudbaseScope, DeviceAuthPayload> {
    return {
        method: '*',
        path: `${DEVICE_ROOT}${endpoint}`,
        guards: [createAccessControlGuard(), createMethodGuard(action, allowed, () => methodMessageOf(allowed)), ...authGuards],
        handler: run,
    }
}

/** 吊销指定设备：路径段归属动作为 device.auth/device/revoke */
const revokeDeviceRoute: RouteDefinition<CloudbaseScope, DeviceAuthPayload> = {
    method: '*',
    path: `${DEVICE_ROOT}${ENDPOINTS.devicesPrefix}*`,
    guards: [
        createAccessControlGuard(),
        createMethodGuard(SELF_SERVICE_ACTIONS.revokeDevice, ['DELETE'], () => methodMessageOf(['DELETE'])),
        createSessionGuard(SELF_SERVICE_ACTIONS.revokeDevice, true),
    ],
    // 通配段参数已由路由器统一解码，处理器内部直接取 params.rest
    handler: handleRevokeDevice,
}

/** 设备鉴权路由声明 */
export const deviceRoutes: readonly RouteDefinition<CloudbaseScope, DeviceAuthPayload>[] = [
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
