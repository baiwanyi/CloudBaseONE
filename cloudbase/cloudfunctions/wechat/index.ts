/**
 * 云函数入口：路径分发、作用域装配、HTTP 层守卫与统一响应出口。
 * 复用约定：五个端点的业务编排分别落在 lib/handlers 与 lib/invokePipeline，本文件只做薄路由；
 * HTTP 适配、请求解析、安全响应头、方法校验与 Bearer 解析由 cloudbase/middleware 承担，
 * 异常归一与包络渲染复用 lib/errors 与 lib/requestScope，六字段恒定。
 * 关键约束：本文件不直接调上游、不直接读集合；X-Wx-Action 仅作日志标记，
 * 路由与授权一律以 body 的 action 为准；已认证请求不进入 IP 阶段二。
 */
import { allowedMethodsFor } from './api'
import { getConfig } from './lib/config'
import { API_PREFIX, ENDPOINTS } from './lib/endpoints'
import { ProxyError, toProxyError } from './lib/errors'
import { handleAccountsSync } from './lib/handlers/accountsSync'
import { handleActions } from './lib/handlers/actions'
import { handleIpDeletion } from './lib/handlers/ipDeletion'
import { handleIps } from './lib/handlers/ipPolicy'
import { runInvokePipeline } from './lib/invokePipeline'
import { guardBeforeAuth, resolveClientIp } from './lib/ipPolicy'
import { flushLogs, logRequest } from './lib/logger'
import { MSG } from './lib/messageTexts'
import { failResult, type RequestScope } from './lib/requestScope'
import type { ProxyResponse } from './types'
import {
    assertMethodAllowed,
    createBodySizeGuard,
    createHttpFunction,
    type CloudFunctionRequest,
    type DispatchResult,
    type ScopeSeed,
} from '../../middleware'
import { createRequestId, digestPrefix, sha256Hex } from '../../middleware/device/crypto'

/** 是否携带任一凭据头：决定该请求能否进入 IP 阶段二 */
function hasCredentialHeader(headers: Record<string, string>): boolean {
    return (
        headers['authorization'] !== undefined ||
        headers['x-wx-client-id'] !== undefined ||
        headers['x-wx-signature'] !== undefined
    )
}

/** 分发请求：按路径交给对应处理器，方法白名单统一在此断言 */
async function dispatch(
    method: string,
    path: string,
    headers: Record<string, string>,
    query: Record<string, string>,
    rawBody: string,
    scope: RequestScope,
): Promise<DispatchResult<ProxyResponse>> {
    if (path === ENDPOINTS.accountsSync) {
        return handleAccountsSync(method, rawBody, scope, headers)
    }
    if (path === ENDPOINTS.actions) {
        return handleActions(method, scope, headers)
    }
    if (path === ENDPOINTS.ips) {
        return handleIps(method, query, rawBody, scope, headers)
    }
    if (path.startsWith(ENDPOINTS.ipsPrefix)) {
        return handleIpDeletion(method, path, scope, headers)
    }
    if (path === ENDPOINTS.invoke) {
        assertMethodAllowed(method, allowedMethodsFor(ENDPOINTS.invoke), MSG.common.invokePost)
        return runInvokePipeline(headers, rawBody, scope)
    }
    throw new ProxyError({ code: 'NOT_FOUND', message: MSG.common.pathNotFound })
}

/** 创建业务作用域：只填初始值，来源 IP / 请求体体积与摘要由入口工厂回填 */
function createRequestScope(seed: ScopeSeed): RequestScope {
    return {
        requestId: seed.requestId,
        startedAt: seed.startedAt,
        clientIp: null,
        clientId: null,
        account: null,
        action: null,
        actionMismatch: false,
        bodyBytes: 0,
        bodyDigest: '',
        attempts: 0,
        tokenRefreshed: false,
    }
}

/** 分发适配：把归一化请求摊平给业务 dispatch，保持既有路由签名不变 */
async function dispatchRequest(request: CloudFunctionRequest, scope: RequestScope): Promise<DispatchResult<ProxyResponse>> {
    return dispatch(request.method, request.path, request.headers, request.query, request.rawBody, scope)
}

/** 云函数入口：HTTP 层编排交给中间件工厂，本函数只声明作用域、守卫、分发与错误映射 */
export const main = createHttpFunction<RequestScope, ProxyResponse>({
    pathPrefix: API_PREFIX,
    createScope: createRequestScope,
    createRequestId,
    digestBody: (rawBody) => digestPrefix(sha256Hex(rawBody)),
    resolveClientIp: (event) => resolveClientIp(event),
    // 响应渲染发生在异常归一之后，仍会求值该回调：配置缺失时必须降级为空数组，
    // 让错误经 normalizeError 映射为 CONFIG_MISSING 六字段响应，而不是让 handler 直接 reject
    corsOrigins: (): readonly string[] => {
        try {
            return getConfig().corsOrigins
        } catch {
            return []
        }
    },
    guards: [
        createBodySizeGuard<RequestScope>((): number => getConfig().maxBodyBytes),
        async (request, scope): Promise<void> => {
            await guardBeforeAuth(scope.clientIp, hasCredentialHeader(request.headers))
        },
    ],
    dispatch: dispatchRequest,
    normalizeError: (error, scope): DispatchResult<ProxyResponse> => {
        const proxyError = toProxyError(error)
        return failResult(scope.requestId, scope.action, proxyError, {
            attempts: scope.attempts,
            durationMs: Date.now() - scope.startedAt,
            ...(scope.tokenRefreshed ? { tokenRefreshed: true } : {}),
        })
    },
    resolveResponseHeaders: (result): Record<string, string> | undefined => {
        const retryAfterSeconds = result.payload.error?.retryAfterSeconds
        return retryAfterSeconds === undefined ? undefined : { 'Retry-After': String(retryAfterSeconds) }
    },
    onCompleted: ({ scope, result }) => {
        logRequest({
            requestId: scope.requestId,
            eventType: 'request',
            clientId: scope.clientId,
            account: scope.account,
            action: scope.action,
            ok: result.payload.ok,
            errcode: result.payload.error?.errcode ?? null,
            errorCode: result.payload.error?.code ?? null,
            httpStatus: result.status,
            durationMs: Date.now() - scope.startedAt,
            attempts: scope.attempts,
            tokenRefreshed: scope.tokenRefreshed,
            bodyBytes: scope.bodyBytes,
            bodyDigest: scope.bodyDigest,
            clientIp: scope.clientIp,
            actionMismatch: scope.actionMismatch,
            detail: null,
            createdAt: Date.now(),
        })
        void flushLogs()
    },
})
