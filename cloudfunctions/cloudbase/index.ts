/**
 * 统一云函数入口：以单一函数承载设备鉴权、配对码签发、平台初始化与云开发信息能力。
 * 复用约定：事件归一、路由匹配、全局管道与统一出口由 runtime 编排；本文件只声明入口选项，
 * 来源 IP 解析与耗时由 middleware 的管道写入作用域，路由级守卫由 middleware 提供。
 * 关键约束：网关可能剥掉 /cloudbase 前缀，必须在进入路由前补回；配对码签发与平台初始化
 * 只由服务端 API Key 凭据保护，HTTP 形态只接受 POST，Event 形态无方法语义不参与判定；
 * 未知路径统一 404 且不写请求日志；所有分支的 requestId 必须取自请求作用域；
 * 安全响应头直接沿用运行时默认基线，不在入口重复覆盖。
 */
import { getConfig } from './lib/config'
import { ENDPOINT_MESSAGES } from './lib/messages'
import { writeRequestLog } from './lib/request-log.service'
import { buildMeta, failResult, normalizeRouteError, type RoutePayload } from './lib/response'
import {
    ACCESS_CONTROL_CONFIG_ACTION,
    ACCESS_RULE_LIST_ACTION,
    ACCESS_RULE_REMOVE_ACTION,
    ACCESS_RULE_SET_ACTION,
    API_PREFIX,
    isPairingCredentialValid,
    PAIRING_ACTION,
    PLATFORM_INIT_ACTION,
    readCredentialAction,
    readHttpPath,
    withPath,
} from './lib/routePath'
import { createAccessControlGuard, createCloudbaseScope, resolveScopeClientIp, type CloudbaseScope } from './middleware'
import { handleAccessControlEvent } from './routes/access-control'
import { deviceRoutes } from './routes/auth'
import { handleInfo } from './routes/info'
import { initializePlatform } from './routes/init'
import { issuePairingCodeEvent } from './routes/pairing'
import { defineFunction, type RouteContext, type RouteDefinition } from '../../packages/runtime/src/core'
import { assertMethodAllowed, createRequestId, type DispatchResult, type HttpResponse, isRecord, sanitizeText } from '../../packages/runtime/src/middleware'
import { failEnvelope } from '../../packages/runtime/src/shared/envelope'
import { createEnvelopeNormalizer, type NormalizedFailure } from '../../packages/runtime/src/shared/error-normalizer'
import { createConsoleRequestLogger, type RequestLogEntry } from '../../packages/runtime/src/shared/request-log'

/** 配对码签发的动作标记：用于区分日志归属，不进入响应 */
const PAIRING_ACTION_SCOPE = 'cloudbase/pairing'
/** 平台初始化的动作标记：同样只用于日志归属 */
const PLATFORM_INIT_SCOPE = 'cloudbase/init'

/** 需要服务端 API Key 凭据的全部动作 */
const CREDENTIAL_ACTIONS = [
    PAIRING_ACTION,
    PLATFORM_INIT_ACTION,
    ACCESS_RULE_SET_ACTION,
    ACCESS_RULE_REMOVE_ACTION,
    ACCESS_CONTROL_CONFIG_ACTION,
    ACCESS_RULE_LIST_ACTION,
] as const

/** 判断动作是否属于来源准入管理端点 */
type AccessControlAction = typeof ACCESS_RULE_SET_ACTION | typeof ACCESS_RULE_REMOVE_ACTION | typeof ACCESS_CONTROL_CONFIG_ACTION | typeof ACCESS_RULE_LIST_ACTION

/** 收窄来源准入动作 */
function isAccessControlAction(action: string): action is AccessControlAction {
    return action === ACCESS_RULE_SET_ACTION
        || action === ACCESS_RULE_REMOVE_ACTION
        || action === ACCESS_CONTROL_CONFIG_ACTION
        || action === ACCESS_RULE_LIST_ACTION
}

/** 请求日志：设备鉴权与云开发信息各自保持原作用域名 */
const logDeviceRequest = createConsoleRequestLogger('device-auth')
const logInfoRequest = createConsoleRequestLogger('cloudbase-info')

/** 来源准入守卫实例：凭据端点与信息端点共用同一判定口径 */
const credentialAccessGuard = createAccessControlGuard()

/** 未识别异常的兜底文案：按动作域区分，未识别动作使用中性文案 */
function internalMessageOf(action: string): string {
    if (action.startsWith('device.auth')) return ENDPOINT_MESSAGES.internal
    if (action === PLATFORM_INIT_SCOPE) return '平台初始化失败'
    if (action === PAIRING_ACTION_SCOPE) return '配对码签发失败'
    if (action.startsWith('cloudbase/')) return '云开发管理操作失败'
    if (action === 'cloudbase/info' || action === 'cloudbase/router') return '云开发信息查询失败'
    return '请求处理失败'
}

/** 判定 HTTP 形态调用：Event 形态没有 httpMethod，方法白名单只对 HTTP 生效 */
function isHttpInvocation(event: unknown): boolean {
    return isRecord(event) && typeof event['httpMethod'] === 'string'
}

/** 根路径处理器：识别带凭据的签发/初始化动作，其余交给云开发信息 */
async function handleRoot(ctx: RouteContext<CloudbaseScope>): Promise<DispatchResult<RoutePayload<unknown>>> {
    const credentialAction = readCredentialAction(ctx.request.event)
    const action = credentialAction?.['action']
    if (credentialAction === null || typeof action !== 'string' || !CREDENTIAL_ACTIONS.includes(action as typeof CREDENTIAL_ACTIONS[number])) {
        return handleInfo(ctx)
    }
    // 方法校验先于动作赋值：405 时 action 保留初值，与设备路由守卫口径一致
    await credentialAccessGuard(ctx.request, ctx.scope)
    if (isHttpInvocation(ctx.request.event)) {
        assertMethodAllowed(ctx.request.method, ['POST'])
    }
    ctx.scope.action = action === PLATFORM_INIT_ACTION
        ? PLATFORM_INIT_SCOPE
        : action === PAIRING_ACTION
            ? PAIRING_ACTION_SCOPE
            : `cloudbase/${action}`
    if (!isPairingCredentialValid(credentialAction['credential'], getConfig().apiKey)) {
        return failResult<unknown>(ctx.scope, null, 401, 'AUTH_INVALID', '服务端凭据无效')
    }
    if (action === PLATFORM_INIT_ACTION) {
        return initializePlatform(ctx.scope)
    }
    if (isAccessControlAction(action)) {
        return handleAccessControlEvent(credentialAction, ctx.scope)
    }
    const envelope = await issuePairingCodeEvent(credentialAction, ctx.scope)
    return { status: envelope.ok ? 200 : 500, payload: envelope }
}

/** 路由汇总：设备鉴权（6 条）+ 云开发信息 + 根路径（配对码兼容） */
const routes: readonly RouteDefinition<CloudbaseScope, RoutePayload<unknown>>[] = [
    ...deviceRoutes,
    {
        method: '*',
        path: '/info',
        handler: handleInfo,
    },
    {
        method: '*',
        path: '/',
        handler: handleRoot,
    },
]

/** 错误归一：识别业务异常，其余按动作域给出统一文案 */
const normalizeError = createEnvelopeNormalizer<RoutePayload<unknown>, CloudbaseScope>({
    mapError: (error, scope): NormalizedFailure<RoutePayload<unknown>> =>
        normalizeRouteError<unknown>(error, scope, scope.action, internalMessageOf(scope.action)),
    fallback: (error, scope): NormalizedFailure<RoutePayload<unknown>> =>
        failResult<unknown>(scope, scope.action, 500, 'INTERNAL_ERROR', internalMessageOf(scope.action)),
})

/** 管道 + 路由入口 */
const routerMain = defineFunction<CloudbaseScope, RoutePayload<unknown>>({
    pathPrefix: API_PREFIX,
    createScope: createCloudbaseScope,
    createRequestId,
    middlewares: [resolveScopeClientIp],
    routes,
    onMiss: (ctx): DispatchResult<RoutePayload<unknown>> => ({
        status: 404,
        payload: failEnvelope(ctx.scope.requestId, null, {
            code: 'NOT_FOUND',
            errcode: null,
            message: ENDPOINT_MESSAGES.notFound,
            retryable: false,
        }, buildMeta(ctx.scope)),
    }),
    normalizeError,
    // 审计落库必须等写入完成再返回，规避云函数冻结导致日志丢失
    shouldAwaitCompletion: true,
    onCompleted: async ({ scope, result, method, path }): Promise<void> => {
        if (scope.action === PAIRING_ACTION_SCOPE || scope.action === PLATFORM_INIT_SCOPE) {
            return
        }
        const entry: RequestLogEntry = {
            requestId: scope.requestId,
            status: result.status,
            ok: result.payload.ok,
            durationMs: performance.now() - scope.startMono,
            errorCode: result.payload.error?.code ?? null,
            clientIp: scope.clientIp,
            clientId: scope.clientId,
            action: scope.action,
            method,
            path: sanitizeText(path, 200),
            bodyBytes: scope.bodyBytes,
        }
        const logger = scope.action.startsWith('device.auth') ? logDeviceRequest : logInfoRequest
        logger(entry)
        await writeRequestLog(entry)
    },
})

/**
 * 云函数入口：先按网关约定补全路径，再交给路由表。
 * 补全是 Web 函数网关的形态差异（可能剥掉 /cloudbase），不属于路由职责。
 */
export async function main(event: unknown): Promise<HttpResponse> {
    return routerMain(withPath(event, readHttpPath(event)))
}
