/**
 * 云函数入口工厂：把「事件归一 → 作用域创建 → 前置守卫 → 业务分发 → 异常归一 → 日志钩子 →
 * 统一响应」固化为一次编排，各云函数只需声明自己的作用域、守卫与分发入口。
 * 复用约定：工厂不感知业务错误码、业务包络与业务日志字段——错误映射由 normalizeError 注入，
 * 日志由 onCompleted 注入，响应体由 dispatch 返回的 payload 决定，因此可被任意 HTTP 云函数复用。
 * 关键约束：requestId 与 startedAt 在解析之前生成，任何失败分支都能带上请求标识；守卫必须
 * 先于分发串行执行；onCompleted 的异常一律吞掉（仅降级到 console），不得影响已生成的响应；
 * OPTIONS 预检在守卫之前短路返回 204，避免鉴权守卫把合法预检挡掉；
 * awaitCompletion 为真时等待完成钩子结束再返回，规避 serverless 冻结前丢日志。
 */
import { assertCorsOrigins, resolvePreflightHeaders } from './http/cors'
import { resolveClientIp as resolveDefaultClientIp } from './http/ip'
import { buildCloudFunctionRequest, DEFAULT_MAX_BODY_BYTES } from './http/request'
import { DEFAULT_SECURITY_HEADERS, renderResponse } from './http/response'
import { collectResponseHeaders, readEventOrigin } from './http/response-headers'
import { type HttpGuard, runGuards } from './middleware-chain'
import { createRequestId as defaultRequestId } from './security/crypto'
import { runSideEffectDetached, runSideEffectSafely } from './security/fail-safe'
import type { CloudFunctionRequest, DispatchResult, HttpResponse, RequestScopeBase } from './http/types'
import { failEnvelope } from '../shared/envelope'

/** 作用域种子：解析之前即可确定的请求级元信息 */
export interface ScopeSeed {
    readonly requestId: string
    readonly startedAt: number
}

/** 完成钩子入参：供业务写请求日志，不含原始请求体与请求头 */
export interface CompletionInput<TScope extends RequestScopeBase, TPayload> {
    readonly scope: TScope
    readonly result: DispatchResult<TPayload>
    /** 归一化后的 HTTP 方法，解析失败时为空串 */
    readonly method: string
    /** 剥掉挂载前缀后的路径，解析失败时为空串 */
    readonly path: string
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
    /** 挂载路径前缀（如 /cloudbase），匹配前剥掉；缺省不剥 */
    readonly pathPrefix?: string
    /** 整套安全响应头覆盖项，缺省 DEFAULT_SECURITY_HEADERS */
    readonly securityHeaders?: Readonly<Record<string, string>>
    /** 跨域来源白名单：只放精确来源，缺省空数组即关闭 CORS；含 `*` 视为非法、不输出 CORS 头；可传函数延迟读取配置 */
    readonly corsOrigins?: readonly string[] | (() => readonly string[])
    /** 请求 ID 生成器，缺省复用 security/crypto 的 8 位十六进制实现 */
    readonly createRequestId?: () => string
    /** 请求体摘要：缺省不计算（空串），业务可注入自己的摘要算法 */
    readonly digestBody?: (rawBody: string) => string
    /** 请求体字节上限，缺省 DEFAULT_MAX_BODY_BYTES；超限在解析阶段抛 413 输入错误 */
    readonly maxBodyBytes?: number
    /** 来源 IP 解析：缺省按 requestContext 的候选字段探测 */
    readonly resolveClientIp?: (event: unknown) => string | null
    /** 按分发结果附加响应头（如 Retry-After） */
    readonly resolveResponseHeaders?: (result: DispatchResult<TPayload>, scope: TScope) => Readonly<Record<string, string>> | undefined
    /** 完成钩子：响应渲染前调用，用于请求日志；其异常被吞掉，不影响响应 */
    readonly onCompleted?: (input: CompletionInput<TScope, TPayload>) => void | Promise<void>
    /** 是否等待完成钩子结束再返回；审计类函数开启，缺省不等待（云函数返回后实例可能被冻结） */
    readonly shouldAwaitCompletion?: boolean
}

/** 构造满足 RequestScopeBase 的基础作用域；各云函数可直接复用，构造失败时也用作兜底 */
export function createBaseScope(seed: ScopeSeed): RequestScopeBase {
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
        return { scope: createBaseScope(seed) as TScope, failure: error, hasFailure: true }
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

type CorsOriginsOption = readonly string[] | (() => readonly string[])

/** 读取并校验跨域白名单：函数形态返回值与数组形态走同一校验，非法配置直接暴露 */
function resolveValidatedOrigins(corsOrigins: CorsOriginsOption): readonly string[] {
    const origins = typeof corsOrigins === 'function' ? corsOrigins() : corsOrigins
    assertCorsOrigins(origins)
    return origins
}

/**
 * 创建云函数入口。
 * 返回的函数符合平台「事件进、响应出」的调用约定，可直接作为 handler 导出。
 */
export function createHttpFunction<TScope extends RequestScopeBase, TPayload>(
    options: HttpFunctionOptions<TScope, TPayload>,
): (event: unknown) => Promise<HttpResponse> {
    const {
        shouldAwaitCompletion = false,
        createScope,
        createRequestId = defaultRequestId,
        digestBody,
        dispatch,
        corsOrigins = [],
        guards = [],
        maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
        normalizeError,
        onCompleted,
        pathPrefix = '',
        resolveClientIp = resolveDefaultClientIp,
        resolveResponseHeaders,
        securityHeaders = DEFAULT_SECURITY_HEADERS,
    } = options

    // 数组形态在构造期校验：跨域配置错误必须立即暴露，不能等到请求时才静默不输出 CORS 头
    if (typeof corsOrigins !== 'function') {
        assertCorsOrigins(corsOrigins)
    }
    if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
        throw new Error('maxBodyBytes 必须是正整数')
    }

    return async function main(event: unknown): Promise<HttpResponse> {
        let requestId: string
        try {
            requestId = createRequestId()
        } catch {
            requestId = ''
        }
        const startedAt = Date.now()
        const seed: ScopeSeed = { requestId, startedAt }
        // 日志所需的方法与路径在解析前给空串，解析成功后由归一化请求覆盖
        let requestMethod = ''
        let requestPath = ''

        const { scope, failure: scopeFailure, hasFailure: hasScopeFailure } = resolveScope(createScope, seed)

        // 解析前先取 Origin，失败分支也能带上 CORS 头；解析成功后由归一化请求覆盖
        let requestOrigin = readEventOrigin(event)
        let result: DispatchResult<TPayload>
        try {
            if (hasScopeFailure) {
                throw scopeFailure
            }
            const request = buildCloudFunctionRequest(event, { pathPrefix, requestId, startedAt, digestBody, resolveClientIp, maxBodyBytes })
            requestMethod = request.method
            requestPath = request.path
            requestOrigin = request.headers['origin']
            scope.clientIp = request.clientIp
            scope.bodyBytes = request.bodyBytes
            scope.bodyDigest = request.bodyDigest
            if (request.method === 'OPTIONS') {
                // 预检只回写 CORS 头，不进入守卫与分发：鉴权类守卫会把浏览器的合法预检挡掉
                const allowedOrigins = resolveValidatedOrigins(corsOrigins)
                return renderResponse(204, null, resolvePreflightHeaders(
                    requestOrigin,
                    allowedOrigins,
                    request.headers['access-control-request-method'],
                    request.headers['access-control-request-headers'],
                ), securityHeaders)
            }
            await runGuards(guards, request, scope)
            result = await dispatch(request, scope)
        } catch (error) {
            const normalized = normalizeFailure<TPayload, TScope>(error, scope, normalizeError)
            if (normalized === null) {
                // 归一二次抛错时仍返回带 requestId 的六字段包络，并保留 CORS 与附加头收集
                const fallbackResult: DispatchResult<TPayload> = {
                    status: 500,
                    payload: failEnvelope(scope.requestId, null, {
                        code: 'INTERNAL_ERROR',
                        errcode: null,
                        message: '请求处理失败',
                        retryable: false,
                    }, { attempts: 0, durationMs: Date.now() - scope.startedAt }) as TPayload,
                }
                const fallbackHeaders = collectResponseHeaders<TPayload, TScope>(
                    requestOrigin, resolveValidatedOrigins(corsOrigins), resolveResponseHeaders, fallbackResult, scope,
                )
                return renderResponse(500, fallbackResult.payload, fallbackHeaders, securityHeaders)
            }
            result = normalized
        }

        if (onCompleted !== undefined) {
            const runHook = (): void | Promise<void> => onCompleted({ scope, result, method: requestMethod, path: requestPath })
            if (shouldAwaitCompletion) {
                // 完成钩子绝不能影响已构造的响应：非 Error 抛出也必须吞掉
                await runSideEffectSafely('onCompleted', runHook, true)
            } else {
                runSideEffectDetached('onCompleted', runHook)
            }
        }

        const extraHeaders = collectResponseHeaders<TPayload, TScope>(
            requestOrigin, resolveValidatedOrigins(corsOrigins), resolveResponseHeaders, result, scope,
        )
        return renderResponse(result.status, result.payload, extraHeaders, securityHeaders)
    }
}
