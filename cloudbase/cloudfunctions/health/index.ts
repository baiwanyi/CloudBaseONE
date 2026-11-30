/**
 * 独立健康检查云函数：对外端点 GET /health，不依赖鉴权、配置就绪或业务守卫。
 * 复用约定：HTTP 编排走 cloudbase/middleware；响应包络、错误归一、请求日志与契约版本
 * 统一取自 cloudbase/shared；本函数不引用任何其它云函数模块。
 * 关键约束：配置缺失时仍返回 200 并给出 isConfigReady=false；只回显 serverTime/windowSeconds/
 * apiVersion/配置就绪标志，绝不读取或回显密钥、环境 ID、数据库信息与业务参数。
 */
import { getPlatformConfig } from './lib/config'
import {
    type CloudFunctionRequest,
    createHttpFunction,
    createRequestId,
    type DispatchResult,
    type ScopeSeed,
} from '../../middleware'
import { ACTION_COUNT } from '../../shared/action-manifest'
import { API_VERSION } from '../../shared/contract'
import {
    type Envelope,
    type EnvelopeMeta,
    failEnvelope,
    internalEnvelope,
    okEnvelope,
} from '../../shared/envelope'
import { createEnvelopeNormalizer, type NormalizedFailure } from '../../shared/error-normalizer'
import { createConsoleRequestLogger } from '../../shared/request-log'

/** 健康检查作用域：仅含中间件公共字段，无需业务字段 */
interface HealthScope {
    readonly requestId: string
    readonly startedAt: number
    clientIp: string | null
    bodyBytes: number
    bodyDigest: string
}

/** 健康检查对外数据形状：固定五项，新增字段须同步 api 契约说明 */
interface HealthData {
    readonly serverTime: number
    readonly windowSeconds: number
    readonly apiVersion: string
    readonly actionCount: number
    readonly isConfigReady: boolean
}

/** 健康检查响应：数据为固定形状，成功分支恒非空 */
type HealthPayload = Envelope<HealthData | null>

/** 请求日志记录器：结构化单行输出，不落库 */
const logRequest = createConsoleRequestLogger('health')

/** 创建健康作用域：只填中间件要求的公共字段 */
function createScope(seed: ScopeSeed): HealthScope {
    return {
        requestId: seed.requestId,
        startedAt: seed.startedAt,
        clientIp: null,
        bodyBytes: 0,
        bodyDigest: '',
    }
}

/** 组装 meta：健康检查不重试、不刷新令牌，只报耗时 */
function buildMeta(scope: HealthScope): EnvelopeMeta {
    return { attempts: 0, durationMs: Date.now() - scope.startedAt }
}

/** 组装成功响应：action 为 null，六字段包络恒定 */
function okResult(scope: HealthScope, data: HealthData): DispatchResult<HealthPayload> {
    return { status: 200, payload: okEnvelope<HealthData>(scope.requestId, data, buildMeta(scope)) }
}

/** 组装路由失败响应：404 与 405 共用，错误码由调用方指定 */
function routeFailure(scope: HealthScope, code: 'NOT_FOUND' | 'METHOD_NOT_ALLOWED', message: string): DispatchResult<HealthPayload> {
    return {
        status: code === 'NOT_FOUND' ? 404 : 405,
        payload: failEnvelope<HealthData, 'NOT_FOUND' | 'METHOD_NOT_ALLOWED'>(
            scope.requestId,
            null,
            { code, errcode: null, message, retryable: false },
            buildMeta(scope),
        ),
    }
}

/**
 * 健康分发：只接受 GET /health，其余路径或方法返回 404/405。
 * 不执行守卫、不读请求体，确保配置缺失或大包场景下仍能自证存活。
 */
function dispatch(request: CloudFunctionRequest, scope: HealthScope): Promise<DispatchResult<HealthPayload>> {
    return Promise.resolve(computeHealth(request, scope))
}

/** 同步计算健康响应：全链路无 await，保证配置缺失时也能立即返回 */
function computeHealth(request: CloudFunctionRequest, scope: HealthScope): DispatchResult<HealthPayload> {
    if (request.path !== '/health') {
        return routeFailure(scope, 'NOT_FOUND', '路径不存在')
    }
    if (request.method !== 'GET') {
        return routeFailure(scope, 'METHOD_NOT_ALLOWED', '该路径只接受 GET')
    }
    const probe = getPlatformConfig()
    return okResult(scope, {
        serverTime: Date.now(),
        windowSeconds: probe.signatureWindowSeconds,
        apiVersion: API_VERSION,
        // 动作数量取自构建期快照，不在运行期 import wechat 的动作表
        actionCount: ACTION_COUNT,
        isConfigReady: probe.ready,
    })
}

/** 兜底包络构造：异常信息只取 message，不回显堆栈 */
function fallbackFailure(error: unknown, scope: HealthScope): NormalizedFailure<HealthPayload> {
    const message = error instanceof Error ? error.message : '健康检查异常'
    return { status: 500, payload: internalEnvelope<HealthData>(scope.requestId, message, buildMeta(scope)) }
}

/** 错误归一：健康检查无业务错误类型，任何异常都归为 500 兜底包络 */
const normalizeError = createEnvelopeNormalizer<HealthPayload, HealthScope>({
    mapError: (error, scope): NormalizedFailure<HealthPayload> => fallbackFailure(error, scope),
    fallback: (error, scope): NormalizedFailure<HealthPayload> => fallbackFailure(error, scope),
})

/** 云函数入口：无守卫、无 body 摘要，保证健康检查在任何配置状态下可用 */
export const main = createHttpFunction<HealthScope, HealthPayload>({
    createScope,
    createRequestId,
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

/** 统一响应出口由中间件提供，保持与其它函数相同的引用形态 */
export { renderResponse } from '../../middleware'
