/**
 * 云函数入口：路由声明、作用域装配、HTTP 层守卫与统一响应出口。
 * 复用约定：路径分发交给 packages/runtime 的路由表，五个端点的业务编排分别落在 lib/handlers 与
 * lib/invokePipeline；HTTP 适配、请求解析、安全响应头与 Bearer 解析由 packages/runtime 承担，
 * 异常归一与包络渲染复用 lib/errors 与 lib/requestScope，六字段恒定。
 * 关键约束：所有路由以通配方法注册，方法白名单仍由各 handler 断言，保证 405 文案与错误码不变；
 * 未知路径抛 ProxyError 并交由既有错误归一出包络；已认证请求不进入 IP 阶段二。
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
import { ipGuard } from './lib/ipPolicy'
import { flushLogs, logRequest } from './lib/logger'
import { MSG } from './lib/messageTexts'
import { failResult, type RequestScope } from './lib/requestScope'
import type { ProxyResponse } from './types'
import { defineFunction, type RouteContext, type RouteDefinition } from '../../packages/runtime/src/core'
import {
    assertMethodAllowed,
    createBodySizeGuard,
    createIpGuardHttpGuard,
    type DispatchResult,
    resolveClientIp as resolveGatewayClientIp,
    type ScopeSeed,
} from '../../packages/runtime/src/middleware'
import { createRequestId, digestPrefix, sha256Hex } from '../../packages/wechat-auth/src/crypto'

/** 是否携带任一凭据头：决定该请求能否进入 IP 阶段二 */
function hasCredentialHeader(headers: Record<string, string>): boolean {
    return (
        headers['authorization'] !== undefined ||
        headers['x-wx-client-id'] !== undefined ||
        headers['x-wx-signature'] !== undefined
    )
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

/**
 * 路由声明：方法与路径的判定交给路由表，方法白名单留给各 handler。
 * `/v1/security/ips/*` 对应「注销指定 IP」，通配段保留原路径拼接口径。
 */
const routes: readonly RouteDefinition<RequestScope, ProxyResponse>[] = [
    {
        method: '*',
        path: ENDPOINTS.accountsSync,
        handler: (ctx: RouteContext<RequestScope>): Promise<DispatchResult<ProxyResponse>> =>
            handleAccountsSync(ctx.request.method, ctx.request.rawBody, ctx.scope, ctx.request.headers),
    },
    {
        method: '*',
        path: ENDPOINTS.actions,
        handler: (ctx: RouteContext<RequestScope>): Promise<DispatchResult<ProxyResponse>> =>
            handleActions(ctx.request.method, ctx.scope, ctx.request.headers),
    },
    {
        method: '*',
        path: ENDPOINTS.ips,
        handler: (ctx: RouteContext<RequestScope>): Promise<DispatchResult<ProxyResponse>> =>
            handleIps(ctx.request.method, ctx.request.query, ctx.request.rawBody, ctx.scope, ctx.request.headers),
    },
    {
        method: '*',
        path: `${ENDPOINTS.ipsPrefix}*`,
        handler: (ctx: RouteContext<RequestScope>): Promise<DispatchResult<ProxyResponse>> =>
            handleIpDeletion(ctx.request.method, ctx.request.path, ctx.scope, ctx.request.headers),
    },
    {
        method: '*',
        path: ENDPOINTS.invoke,
        handler: (ctx: RouteContext<RequestScope>): Promise<DispatchResult<ProxyResponse>> => {
            assertMethodAllowed(ctx.request.method, allowedMethodsFor(ENDPOINTS.invoke), MSG.common.invokePost)
            return runInvokePipeline(ctx.request.headers, ctx.request.rawBody, ctx.scope)
        },
    },
]

/** 云函数入口：HTTP 层编排交给入口工厂，本函数只声明作用域、守卫、路由与错误映射 */
export const main = defineFunction<RequestScope, ProxyResponse>({
    pathPrefix: API_PREFIX,
    createScope: createRequestScope,
    createRequestId,
    digestBody: (rawBody) => digestPrefix(sha256Hex(rawBody)),
    resolveClientIp: (event) => resolveGatewayClientIp(event, getConfig().clientIpField),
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
        createIpGuardHttpGuard<RequestScope>({
            guard: ipGuard,
            hasCredential: (request) => hasCredentialHeader(request.headers),
        }),
    ],
    routes,
    onMiss: (): never => {
        throw new ProxyError({ code: 'NOT_FOUND', message: MSG.common.pathNotFound })
    },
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
