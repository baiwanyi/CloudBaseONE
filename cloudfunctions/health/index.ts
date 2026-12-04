/**
 * 独立健康检查云函数：对外端点 GET /health，不依赖鉴权、配置就绪或业务守卫。
 * 复用约定：事件归一、路由匹配与统一出口由 runtime 编排；本文件只声明入口选项，
 * 配置探针经 lib/scope 注入作用域，耗时由单调时钟起点计算并写入包络与日志。
 * 关键约束：配置缺失仍返回 200 且 isConfigReady=false；只回显 serverTime/windowSeconds/
 * apiVersion/就绪标志，绝不读取或回显密钥、环境 ID 与数据库信息；安全头沿用运行时完整基线。
 */
import { buildFailure, buildMeta, okResult, routeFailure, type HealthData, type HealthPayload } from './lib/response'
import { createHealthScope, type HealthScope } from './lib/scope'
import { defineFunction, type PipelineContext, type RouteMiss } from '../../packages/runtime/src/core'
import { createRequestId, DEFAULT_SECURITY_HEADERS, type DispatchResult, sanitizeText } from '../../packages/runtime/src/middleware'
import { API_VERSION } from '../../packages/runtime/src/shared/contract'
import { internalEnvelope } from '../../packages/runtime/src/shared/envelope'
import { createEnvelopeNormalizer, type NormalizedFailure } from '../../packages/runtime/src/shared/error-normalizer'
import { createConsoleRequestLogger } from '../../packages/runtime/src/shared/request-log'

/** 请求日志记录器：结构化单行输出，不落库 */
const logRequest = createConsoleRequestLogger('health')

/** 组装健康数据：只从作用域中的探针取值，不重新读取环境变量 */
function readHealthData(scope: HealthScope): HealthData {
    return {
        serverTime: Date.now(),
        windowSeconds: scope.probe.signatureWindowSeconds,
        apiVersion: API_VERSION,
        isConfigReady: scope.probe.ready,
    }
}

/** 错误归一：健康检查无业务错误类型，任何异常都归为 500 兜底包络 */
const normalizeError = createEnvelopeNormalizer<HealthPayload, HealthScope>({
    mapError: (error, scope): NormalizedFailure<HealthPayload> => buildFailure(scope, error),
    fallback: (error, scope): NormalizedFailure<HealthPayload> => ({
        status: 500,
        payload: internalEnvelope<HealthData>(scope.requestId, '健康检查异常', buildMeta(scope)),
    }),
})

/** 云函数入口：路径与方法判定交给路由表，耗时由作用域单调时钟统一计算 */
export const main = defineFunction<HealthScope, HealthPayload>({
    createScope: createHealthScope,
    createRequestId,
    normalizeError,
    securityHeaders: DEFAULT_SECURITY_HEADERS,
    routes: [
        {
            method: 'GET',
            path: '/health',
            handler: (ctx): DispatchResult<HealthPayload> => okResult(ctx.scope, readHealthData(ctx.scope)),
        },
    ],
    // 405 响应按 RFC 7231 回写 Allow，允许方法由本函数唯一路由决定
    resolveResponseHeaders: (result): Readonly<Record<string, string>> | undefined =>
        result.status === 405 ? { Allow: 'GET' } : undefined,
    onMiss: (ctx: PipelineContext<HealthScope>, miss: RouteMiss): DispatchResult<HealthPayload> =>
        miss.status === 404
            ? routeFailure(ctx.scope, 'NOT_FOUND', '路径不存在')
            : routeFailure(ctx.scope, 'METHOD_NOT_ALLOWED', `该路径只接受 ${miss.allowed.join('、')}`),
    onCompleted: ({ scope, result, method, path }): void => {
        logRequest({
            requestId: scope.requestId,
            status: result.status,
            ok: result.payload.ok,
            durationMs: performance.now() - scope.startMono,
            errorCode: result.payload.error?.code ?? null,
            clientIp: scope.clientIp,
            clientId: null,
            action: 'health.check',
            method,
            path: sanitizeText(path, 200),
            bodyBytes: scope.bodyBytes,
        })
    },
})
