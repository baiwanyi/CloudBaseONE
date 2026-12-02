/**
 * 设备鉴权路由：对外提供配对、会话、续期、登出与设备管理端点。
 * 复用约定：HTTP 编排、请求解析、安全响应头与日志由 middleware 承担；本模块只声明路径白名单、
 * 动作名与分发，业务编排落在 handlers/，响应包络与错误归一复用 lib/response。
 * 关键约束：来源 IP 在分发前解析并回填作用域；未知路径统一 404，方法白名单不匹配由中间件抛 405；
 * 响应只含白名单字段，不回显密钥、环境 ID、请求头、堆栈或客户端 IP 明文。
 */
import { handleDevices, handleLogout, handleRevokeDevice } from './handlers/device'
import { handlePair } from './handlers/pair'
import { handleRefresh, handleSession } from './handlers/session'
import type { CloudFunctionRequest, DispatchResult, ScopeSeed } from '../../../middleware'
import { assertMethodAllowed, createHttpFunction, createRequestId } from '../../../middleware'
import { createEnvelopeNormalizer, type NormalizedFailure } from '../../../shared/error-normalizer'
import { createConsoleRequestLogger } from '../../../shared/request-log'
import { getConfig, type CloudbaseFunctionConfig } from '../lib/config'
import { API_PREFIX, ENDPOINTS } from '../lib/endpoints'
import { resolveClientIp } from '../lib/ipGuard'
import { ENDPOINT_MESSAGES } from '../lib/messages'
import { createRouteScope, failResult, normalizeRouteError, type RoutePayload, type RouteScope } from '../lib/response'

/** 请求作用域 */
type DeviceAuthScope = RouteScope

/** 响应包络 */
type DeviceAuthPayload = RoutePayload<Record<string, unknown>>

/** 端点方法白名单 */
const ALLOWED_METHODS: Readonly<Record<string, readonly string[]>> = {
    [ENDPOINTS.pair]: ['POST'],
    [ENDPOINTS.session]: ['POST'],
    [ENDPOINTS.refresh]: ['POST'],
    [ENDPOINTS.logout]: ['POST'],
    [ENDPOINTS.devices]: ['GET'],
    [ENDPOINTS.devicesPrefix]: ['DELETE'],
}

/** 请求日志 */
const logRequest = createConsoleRequestLogger('device-auth')

/** 构造作用域：动作初值在分发阶段按路径改写 */
const createScope = (seed: ScopeSeed): DeviceAuthScope => createRouteScope(seed, 'device.auth/unknown')

/** 移除网关前缀，得到函数内路径 */
function normalizePath(path: string): string {
    if (path === API_PREFIX || path === '/') return '/'
    if (path.startsWith(`${API_PREFIX}/`)) return path.slice(API_PREFIX.length)
    return path
}

/** 取得端点动作名，用于包络 action 与日志 */
function actionOf(path: string, method: string): string {
    if (path === ENDPOINTS.pair) return 'device.auth/pair'
    if (path === ENDPOINTS.session) return 'device.auth/session'
    if (path === ENDPOINTS.refresh) return 'device.auth/refresh'
    if (path === ENDPOINTS.logout) return 'device.auth/logout'
    if (path === ENDPOINTS.devices && method === 'GET') return 'device.auth/devices'
    if (path.startsWith(ENDPOINTS.devicesPrefix)) return 'device.auth/device/revoke'
    return 'device.auth/unknown'
}

/** 分发端点请求：路径与方法校验后交给对应处理器 */
async function dispatch(request: CloudFunctionRequest, scope: DeviceAuthScope): Promise<DispatchResult<DeviceAuthPayload>> {
    const config: CloudbaseFunctionConfig = getConfig()
    scope.clientIp = resolveClientIp(request, config)
    const path = normalizePath(request.path)
    const methods = ALLOWED_METHODS[path]
    if (methods === undefined && !path.startsWith(ENDPOINTS.devicesPrefix)) {
        return failResult<Record<string, unknown>>(scope, 'device.auth/unknown', 404, 'NOT_FOUND', ENDPOINT_MESSAGES.notFound)
    }
    const allowed = methods ?? ALLOWED_METHODS[ENDPOINTS.devicesPrefix] ?? []
    const methodMessage = request.method === 'GET' ? ENDPOINT_MESSAGES.methodGet
        : request.method === 'DELETE' ? ENDPOINT_MESSAGES.methodDelete
            : ENDPOINT_MESSAGES.methodPost
    assertMethodAllowed(request.method, allowed, methodMessage)
    const action = actionOf(path, request.method)
    scope.action = action

    if (path === ENDPOINTS.pair) return handlePair(request, scope, action)
    if (path === ENDPOINTS.session) return handleSession(request, scope, action)
    if (path === ENDPOINTS.refresh) return handleRefresh(request, scope, action)
    if (path === ENDPOINTS.logout) return handleLogout(request, scope, action)
    if (path === ENDPOINTS.devices) return handleDevices(request, scope, action)
    return handleRevokeDevice(request, scope, action, path)
}

/** 错误归一：识别业务异常，其余以统一文案归为 500 */
const normalizeError = createEnvelopeNormalizer<DeviceAuthPayload, DeviceAuthScope>({
    mapError: (error, scope): NormalizedFailure<DeviceAuthPayload> =>
        normalizeRouteError<Record<string, unknown>>(error, scope, scope.action, ENDPOINT_MESSAGES.internal),
    fallback: (error, scope): NormalizedFailure<DeviceAuthPayload> =>
        failResult<Record<string, unknown>>(scope, scope.action, 500, 'INTERNAL_ERROR', ENDPOINT_MESSAGES.internal),
})

/** 设备鉴权 HTTP 入口：由统一入口按路径分发 */
export const authHandler = createHttpFunction<DeviceAuthScope, DeviceAuthPayload>({
    createScope,
    createRequestId,
    pathPrefix: API_PREFIX,
    dispatch,
    normalizeError,
    onCompleted: ({ scope, result }): void => {
        logRequest({
            requestId: scope.requestId,
            status: result.status,
            ok: result.payload.ok,
            durationMs: Date.now() - scope.startedAt,
            errorCode: result.payload.error?.code ?? null,
        })
    },
})
