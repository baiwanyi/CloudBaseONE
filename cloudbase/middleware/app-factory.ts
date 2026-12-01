/**
 * 云函数入口工厂：把「事件归一 → 作用域创建 → 前置守卫 → 业务分发 → 异常归一 → 日志钩子 →
 * 统一响应」固化为一次编排，各云函数只需声明自己的作用域、守卫与分发入口。
 * 复用约定：工厂不感知业务错误码、业务包络与业务日志字段——错误映射由 normalizeError 注入，
 * 日志由 onCompleted 注入，响应体由 dispatch 返回的 payload 决定，因此可被任意 HTTP 云函数复用。
 * 关键约束：requestId 与 startedAt 在解析之前生成，任何失败分支都能带上请求标识；守卫必须
 * 先于分发串行执行；onCompleted 的异常一律吞掉（仅降级到 console），不得影响已生成的响应。
 */
import { resolveCorsHeaders } from './http/cors'
import { resolveClientIp as resolveDefaultClientIp } from './http/ip'
import { buildCloudFunctionRequest } from './http/request'
import { DEFAULT_SECURITY_HEADERS, renderResponse } from './http/response'
import { type HttpGuard, runGuards } from './middleware-chain'
import { createRequestId as defaultRequestId } from './security/crypto'
import { runSideEffectDetached } from './security/fail-safe'
import type { CloudFunctionRequest, DispatchResult, HttpResponse, RequestScopeBase } from './http/types'

/** 作用域种子：解析之前即可确定的请求级元信息 */
export interface ScopeSeed {
    readonly requestId: string
    readonly startedAt: number
}

/** 完成钩子入参：供业务写请求日志，不含原始请求体 */
export interface CompletionInput<TScope extends RequestScopeBase, TPayload> {
    readonly scope: TScope
    readonly result: DispatchResult<TPayload>
}

/** createHttpFunction 工厂选项 */
export interface HttpFunctionOptions<TScope extends RequestScopeBase, TPayload> {
    /** 业务作用域工厂：只接收请求级元信息，clientIp / bodyBytes / bodyDigest 由工厂回填 */
    readonly createScope: (seed: ScopeSeed) => TScope
    /** 业务分发入口：入参为归一化请求与作用域，出参为状态码与业务载荷 */
    readonly dispatch: (request: CloudFunctionRequest, scope: TScope) => Promise<DispatchResult<TPayload>>
    /** 异常归一：解析、守卫、分发抛出的异常都经此映射为响应；必须返回而不得再抛 */
    readonly normalizeError: (error: unknown, scope: TScope) => DispatchResult<TPayload>
    /** 前置守卫：按声明顺序在分发之前执行 */
    readonly guards?: readonly HttpGuard<TScope>[]
    /** 挂载路径前缀（如 /wechat），匹配前剥掉；缺省不剥 */
    readonly pathPrefix?: string
    /** 整套安全响应头覆盖项，缺省 DEFAULT_SECURITY_HEADERS */
    readonly securityHeaders?: Readonly<Record<string, string>>
    /** 跨域来源白名单：只放精确来源，缺省空数组即关闭 CORS；含 `*` 视为非法、不输出 CORS 头；可传函数延迟读取配置 */
    readonly corsOrigins?: readonly string[] | (() => readonly string[])
    /** 请求 ID 生成器，缺省复用 security/crypto 的 8 位十六进制实现 */
    readonly createRequestId?: () => string
    /** 请求体摘要：缺省不计算（空串），业务可注入自己的摘要算法 */
    readonly digestBody?: (rawBody: string) => string
    /** 来源 IP 解析：缺省按 requestContext 的候选字段探测 */
    readonly resolveClientIp?: (event: unknown) => string | null
    /** 按分发结果附加响应头（如 Retry-After） */
    readonly resolveResponseHeaders?: (result: DispatchResult<TPayload>, scope: TScope) => Readonly<Record<string, string>> | undefined
    /** 完成钩子：响应渲染前调用，用于请求日志；其异常被吞掉，不影响响应 */
    readonly onCompleted?: (input: CompletionInput<TScope, TPayload>) => void | Promise<void>
}

/** 作用域构造失败时的最小兜底：满足 RequestScopeBase，保证错误归一仍可携带请求标识 */
function buildFallbackScope(seed: ScopeSeed): RequestScopeBase {
    return {
        requestId: seed.requestId,
        startedAt: seed.startedAt,
        clientIp: null,
        bodyBytes: 0,
        bodyDigest: '',
    }
}

/** 作用域解析结果：失败时提供兜底 scope 与原始异常 */
interface ScopeResolution<TScope> {
    readonly scope: TScope
    readonly failure: unknown
    readonly hasFailure: boolean
}

/** 创建业务作用域；构造失败时以兜底 scope 继续，让异常走统一错误归一 */
function resolveScope<TScope extends RequestScopeBase>(
    createScope: (seed: ScopeSeed) => TScope,
    seed: ScopeSeed,
): ScopeResolution<TScope> {
    try {
        return { scope: createScope(seed), failure: undefined, hasFailure: false }
    } catch (error) {
        return { scope: buildFallbackScope(seed) as TScope, failure: error, hasFailure: true }
    }
}

/** 归一业务异常；归一自身抛错时返回 null，由 main 走兜底包络 */
function normalizeFailure<TPayload, TScope extends RequestScopeBase>(
    error: unknown,
    scope: TScope,
    normalizeError: HttpFunctionOptions<TScope, TPayload>['normalizeError'],
): DispatchResult<TPayload> | null {
    try {
        return normalizeError(error, scope)
    } catch {
        return null
    }
}

/** 收集 CORS 与钩子附加头；任一项解析失败时按「不加头」降级 */
function collectResponseHeaders<TPayload, TScope extends RequestScopeBase>(
    requestOrigin: string | undefined,
    corsOrigins: readonly string[] | (() => readonly string[]),
    resolveResponseHeaders: HttpFunctionOptions<TScope, TPayload>['resolveResponseHeaders'],
    result: DispatchResult<TPayload>,
    scope: TScope,
): Readonly<Record<string, string>> {
    const extraHeaders: Record<string, string> = {}
    try {
        const allowedOrigins = typeof corsOrigins === 'function' ? corsOrigins() : corsOrigins
        Object.assign(extraHeaders, resolveCorsHeaders(requestOrigin, allowedOrigins))
        Object.assign(extraHeaders, resolveResponseHeaders?.(result, scope) ?? {})
    } catch {
        // CORS / 附加头解析失败时按「不加头」处理，6 项安全头由 renderResponse 补齐
    }
    return extraHeaders
}

/**
 * 创建云函数入口。
 * 返回的函数符合平台「事件进、响应出」的调用约定，可直接作为 handler 导出。
 */
export function createHttpFunction<TScope extends RequestScopeBase, TPayload>(
    options: HttpFunctionOptions<TScope, TPayload>,
): (event: unknown) => Promise<HttpResponse> {
    const {
        createScope,
        createRequestId = defaultRequestId,
        digestBody,
        dispatch,
        corsOrigins = [],
        guards = [],
        normalizeError,
        onCompleted,
        pathPrefix = '',
        resolveClientIp = resolveDefaultClientIp,
        resolveResponseHeaders,
        securityHeaders = DEFAULT_SECURITY_HEADERS,
    } = options

    return async function main(event: unknown): Promise<HttpResponse> {
        let requestId: string
        try {
            requestId = createRequestId()
        } catch {
            requestId = ''
        }
        const startedAt = Date.now()
        const seed: ScopeSeed = { requestId, startedAt }

        const { scope, failure: scopeFailure, hasFailure: hasScopeFailure } = resolveScope(createScope, seed)

        let requestOrigin: string | undefined
        let result: DispatchResult<TPayload>
        try {
            if (hasScopeFailure) {
                throw scopeFailure
            }
            const request = buildCloudFunctionRequest(event, { pathPrefix, requestId, startedAt, digestBody, resolveClientIp })
            requestOrigin = request.headers['origin']
            scope.clientIp = request.clientIp
            scope.bodyBytes = request.bodyBytes
            scope.bodyDigest = request.bodyDigest
            await runGuards(guards, request, scope)
            result = await dispatch(request, scope)
        } catch (error) {
            const normalized = normalizeFailure<TPayload, TScope>(error, scope, normalizeError)
            if (normalized === null) {
                // 业务归一二次抛错时复用响应层的固定包络兜底，保证出口永不 reject
                return renderResponse(500, undefined, {}, securityHeaders)
            }
            result = normalized
        }

        if (onCompleted !== undefined) {
            runSideEffectDetached('onCompleted', () => onCompleted({ scope, result }))
        }

        const extraHeaders = collectResponseHeaders<TPayload, TScope>(
            requestOrigin, corsOrigins, resolveResponseHeaders, result, scope,
        )
        return renderResponse(result.status, result.payload, extraHeaders, securityHeaders)
    }
}
