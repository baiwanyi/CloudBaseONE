/**
 * 独立健康检查云函数：对外端点 GET /health，不依赖鉴权、配置就绪或业务守卫。
 * 复用约定：HTTP 编排走 cloudbase/middleware 并复用其 createBaseScope；响应包络与错误归一
 * 由 lib/response 与 cloudbase/shared 提供；本函数不引用任何其它云函数模块。
 * 关键约束：配置缺失时仍返回 200 并给出 isConfigReady=false；只回显 serverTime/windowSeconds/
 * apiVersion/配置就绪标志，绝不读取或回显密钥、环境 ID、数据库信息与业务参数。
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
import {
    type CloudFunctionRequest,
    createBaseScope,
    createHttpFunction,
    createRequestId,
    type DispatchResult,
} from '../../middleware'
import { ACTION_COUNT } from '../../shared/action-manifest'
import { API_VERSION } from '../../shared/contract'
import { internalEnvelope } from '../../shared/envelope'
import { createEnvelopeNormalizer, type NormalizedFailure } from '../../shared/error-normalizer'
import { createConsoleRequestLogger } from '../../shared/request-log'

/** 请求日志记录器：结构化单行输出，不落库 */
const logRequest = createConsoleRequestLogger('health')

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

/** 错误归一：健康检查无业务错误类型，任何异常都归为 500 兜底包络 */
const normalizeError = createEnvelopeNormalizer<HealthPayload, HealthScope>({
    mapError: (error, scope): NormalizedFailure<HealthPayload> => buildFailure(scope),
    fallback: (error, scope): NormalizedFailure<HealthPayload> => ({
        status: 500,
        payload: internalEnvelope<HealthData>(scope.requestId, '健康检查异常', buildMeta(scope)),
    }),
})

/** 云函数入口：无守卫、无 body 摘要，保证健康检查在任何配置状态下可用 */
export const main = createHttpFunction<HealthScope, HealthPayload>({
    createScope: createBaseScope,
    createRequestId,
    dispatch: (request, scope): Promise<DispatchResult<HealthPayload>> => Promise.resolve(computeHealth(request, scope)),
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
