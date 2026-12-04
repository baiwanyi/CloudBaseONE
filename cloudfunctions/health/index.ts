/**
 * 独立健康检查云函数：对外端点 GET /health，不依赖鉴权、配置就绪或业务守卫。
 * 复用约定：路由匹配与 404/405 由 packages/runtime 的 defineFunction 统一编排，本文件只声明路由、
 * 作用域、错误归一与完成日志；响应包络与健康数据组装留在 lib/response。
 * 关键约束：配置缺失时仍返回 200 并给出 isConfigReady=false；只回显 serverTime/windowSeconds/
 * apiVersion/配置就绪标志，绝不读取或回显密钥、环境 ID、数据库信息与业务参数；
 * 2026-12-04 实测网关不注入 HSTS，故在本入口的 securityHeaders 中静态补齐。
 */
import { getPlatformConfig } from './lib/config'
import {
    buildFailure,
    buildMeta,
    okResult,
    routeFailure,
    type HealthData,
    type HealthPayload,
    type HealthScope,
} from './lib/response'
import { defineFunction, type PipelineContext, type RouteMiss } from '../../packages/runtime/src/core'
import { createBaseScope, createRequestId, DEFAULT_SECURITY_HEADERS, type DispatchResult } from '../../packages/runtime/src/middleware'
import { API_VERSION } from '../../packages/runtime/src/shared/contract'
import { internalEnvelope } from '../../packages/runtime/src/shared/envelope'
import { createEnvelopeNormalizer, type NormalizedFailure } from '../../packages/runtime/src/shared/error-normalizer'
import { createConsoleRequestLogger } from '../../packages/runtime/src/shared/request-log'

/** 请求日志记录器：结构化单行输出，不落库 */
const logRequest = createConsoleRequestLogger('health')

/** 组装健康数据：配置缺失也照常返回，只把就绪标志置 false */
function readHealthData(): HealthData {
    const probe = getPlatformConfig()
    return {
        serverTime: Date.now(),
        windowSeconds: probe.signatureWindowSeconds,
        apiVersion: API_VERSION,
        isConfigReady: probe.ready,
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

/** 云函数入口：路径与方法判定交给路由表，本函数只声明一条 GET /health */
export const main = defineFunction<HealthScope, HealthPayload>({
    createScope: createBaseScope,
    createRequestId,
    normalizeError,
    // 实测网关不注入 HSTS：在默认 6 项安全头之上静态补齐
    securityHeaders: {
        ...DEFAULT_SECURITY_HEADERS,
        'Strict-Transport-Security': 'max-age=31536000',
    },
    routes: [
        {
            method: 'GET',
            path: '/health',
            handler: (ctx): DispatchResult<HealthPayload> => okResult(ctx.scope, readHealthData()),
        },
    ],
    onMiss: (ctx: PipelineContext<HealthScope>, miss: RouteMiss): DispatchResult<HealthPayload> =>
        miss.status === 404
            ? routeFailure(ctx.scope, 'NOT_FOUND', '路径不存在')
            : routeFailure(ctx.scope, 'METHOD_NOT_ALLOWED', `该路径只接受 ${miss.allowed.join('、')}`),
    onCompleted: ({ scope, result, method, path }): void => {
        logRequest({
            requestId: scope.requestId,
            status: result.status,
            ok: result.payload.ok,
            durationMs: Date.now() - scope.startedAt,
            errorCode: result.payload.error?.code ?? null,
            clientIp: scope.clientIp,
            clientId: null,
            action: 'health.check',
            method,
            path,
            bodyBytes: scope.bodyBytes,
        })
    },
})
