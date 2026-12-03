/**
 * 统一云函数入口：以单一函数承载设备鉴权、配对码签发与云开发信息三类能力。
 * 复用约定：入口分派交给 packages/runtime 的路由表，业务编排分散在 routes/ 与 lib/；
 * 网关路径补全由 lib/routePath 承担，响应包络与错误归一复用 lib/response。
 * 关键约束：网关可能剥掉 /cloudbase 前缀，必须在进入路由前补回；配对码签发只由 CLI 登录态
 * 配合服务端凭据保护，不对外暴露独立路径；未知路径统一 404 且不写请求日志。
 */
import { getConfig } from './lib/config'
import { ENDPOINT_MESSAGES } from './lib/messages'
import { createRouteScope, failResult, normalizeRouteError, type RoutePayload, type RouteScope } from './lib/response'
import { API_PREFIX, isPairingCredentialValid, PAIRING_ACTION, PLATFORM_INIT_ACTION, readCredentialAction, readHttpPath, withPath } from './lib/routePath'
import { deviceRoutes } from './routes/auth'
import { handleInfo } from './routes/info'
import { initializePlatform } from './routes/init'
import { issuePairingCodeEvent } from './routes/pairing'
import { proxyRoutes } from './routes/proxy'
import { defineFunction, type RouteContext, type RouteDefinition } from '../../packages/runtime/src/core'
import { type DispatchResult, type HttpResponse, createRequestId } from '../../packages/runtime/src/middleware'
import { failEnvelope } from '../../packages/runtime/src/shared/envelope'
import { createEnvelopeNormalizer, type NormalizedFailure } from '../../packages/runtime/src/shared/error-normalizer'
import { createConsoleRequestLogger } from '../../packages/runtime/src/shared/request-log'

/** 配对码签发的动作标记：用于区分日志归属，不进入响应 */
const PAIRING_ACTION_SCOPE = 'cloudbase/pairing'
/** 平台初始化的动作标记：同样只用于日志归属 */
const PLATFORM_INIT_SCOPE = 'cloudbase/init'

/** 请求日志：设备鉴权与云开发信息各自保持原作用域名 */
const logDeviceRequest = createConsoleRequestLogger('device-auth')
const logInfoRequest = createConsoleRequestLogger('cloudbase-info')

/** 未识别异常的兜底文案：按动作域区分，保持迁移前的对外表现 */
function internalMessageOf(action: string): string {
    if (action.startsWith('device.auth')) return ENDPOINT_MESSAGES.internal
    if (action === PLATFORM_INIT_SCOPE) return '平台初始化失败'
    return '云开发信息查询失败'
}

/** 根路径处理器：识别带凭据的签发/初始化动作，其余交给云开发信息 */
async function handleRoot(ctx: RouteContext<RouteScope>): Promise<DispatchResult<RoutePayload<unknown>>> {
    const credentialAction = readCredentialAction(ctx.request.event)
    const action = credentialAction?.['action']
    if (credentialAction === null || (action !== PAIRING_ACTION && action !== PLATFORM_INIT_ACTION)) {
        return handleInfo(ctx.request, ctx.scope)
    }
    ctx.scope.action = action === PLATFORM_INIT_ACTION ? PLATFORM_INIT_SCOPE : PAIRING_ACTION_SCOPE
    if (!isPairingCredentialValid(credentialAction['credential'], getConfig().apiKey)) {
        return {
            status: 401,
            payload: failEnvelope(createRequestId(), null, {
                code: 'AUTH_INVALID',
                errcode: null,
                message: '服务端 API Key 凭据无效',
                retryable: false,
            }, { attempts: 0, durationMs: 0 }),
        }
    }
    if (action === PLATFORM_INIT_ACTION) {
        return initializePlatform(ctx.scope)
    }
    const envelope = await issuePairingCodeEvent(credentialAction)
    return { status: envelope.ok ? 200 : 500, payload: envelope }
}

/** 路由汇总：设备鉴权（6 条）+ 云开发信息 + 根路径（配对码兼容） */
const routes: readonly RouteDefinition<RouteScope, RoutePayload<unknown>>[] = [
    ...deviceRoutes,
    ...proxyRoutes,
    {
        method: '*',
        path: '/info',
        handler: (ctx: RouteContext<RouteScope>): Promise<DispatchResult<RoutePayload<unknown>>> =>
            handleInfo(ctx.request, ctx.scope),
    },
    {
        method: '*',
        path: '/',
        handler: handleRoot,
    },
]

/** 错误归一：识别业务异常，其余按动作域给出统一文案 */
const normalizeError = createEnvelopeNormalizer<RoutePayload<unknown>, RouteScope>({
    mapError: (error, scope): NormalizedFailure<RoutePayload<unknown>> =>
        normalizeRouteError<unknown>(error, scope, scope.action, internalMessageOf(scope.action)),
    fallback: (error, scope): NormalizedFailure<RoutePayload<unknown>> =>
        failResult<unknown>(scope, scope.action, 500, 'INTERNAL_ERROR', internalMessageOf(scope.action)),
})

/** 路径补全后的路由入口 */
const routerMain = defineFunction<RouteScope, RoutePayload<unknown>>({
    pathPrefix: API_PREFIX,
    createScope: (seed): RouteScope => createRouteScope(seed, 'cloudbase/router'),
    createRequestId,
    routes,
    onMiss: (): DispatchResult<RoutePayload<unknown>> => ({
        status: 404,
        payload: failEnvelope(createRequestId(), null, {
            code: 'NOT_FOUND',
            errcode: null,
            message: ENDPOINT_MESSAGES.notFound,
            retryable: false,
        }, { attempts: 0, durationMs: 0 }),
    }),
    normalizeError,
    onCompleted: ({ scope, result }): void => {
        if (scope.action === PAIRING_ACTION_SCOPE || scope.action === PLATFORM_INIT_SCOPE) {
            return
        }
        const logger = scope.action.startsWith('device.auth') ? logDeviceRequest : logInfoRequest
        logger({
            requestId: scope.requestId,
            status: result.status,
            ok: result.payload.ok,
            durationMs: Date.now() - scope.startedAt,
            errorCode: result.payload.error?.code ?? null,
        })
    },
})

/**
 * 云函数入口：先按网关约定补全路径，再交给路由表。
 * 补全是 Web 函数网关的形态差异（可能剥掉 /cloudbase），不属于路由职责。
 */
export async function main(event: unknown): Promise<HttpResponse> {
    return routerMain(withPath(event, readHttpPath(event)))
}
