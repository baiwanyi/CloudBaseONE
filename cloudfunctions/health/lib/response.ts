/**
 * 健康检查响应组装：把健康数据与路由/异常失败统一包装成六字段包络。
 * 复用约定：包络构造全部委托 shared/envelope；作用域复用 lib/scope 的定义，
 * 耗时由单调时钟起点计算，覆盖建域到包络构造的完整区间。
 * 关键约束：成功与失败分支的 meta 恒含 attempts/durationMs；公开端点只回固定文案，
 * 不暴露原始异常 message；HttpInputError 的面向客户端文案与状态码必须保留。
 */
import type { DispatchResult } from '../../../packages/runtime/src/middleware'
import type { NormalizedFailure } from '../../../packages/runtime/src/shared/error-normalizer'
import type { HealthScope } from './scope'
import { HttpInputError } from '../../../packages/runtime/src/middleware'
import { failEnvelope, internalEnvelope, okEnvelope, type Envelope, type EnvelopeMeta } from '../../../packages/runtime/src/shared/envelope'

/** 健康检查对外数据形状：固定四项，新增字段须同步 api 契约说明 */
export interface HealthData {
    readonly serverTime: number
    readonly windowSeconds: number
    readonly apiVersion: string
    readonly isConfigReady: boolean
}

/** 健康检查响应：数据为固定形状，成功分支恒非空 */
export type HealthPayload = Envelope<HealthData | null>

/** 组装 meta：耗时取单调时钟，与日志口径一致且不受系统时钟回拨影响 */
export function buildMeta(scope: HealthScope): EnvelopeMeta {
    return { attempts: 0, durationMs: performance.now() - scope.startMono }
}

/** 组装成功响应：action 为 null，六字段包络恒定 */
export function okResult(scope: HealthScope, data: HealthData): DispatchResult<HealthPayload> {
    return { status: 200, payload: okEnvelope<HealthData>(scope.requestId, data, buildMeta(scope)) }
}

/** 组装路由失败响应：404 与 405 共用，错误码由调用方指定 */
export function routeFailure(
    scope: HealthScope,
    code: 'NOT_FOUND' | 'METHOD_NOT_ALLOWED',
    message: string,
): DispatchResult<HealthPayload> {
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
 * 兜底包络构造：公开端点只回显固定文案，绝不暴露原始异常 message。
 * 输入类异常由中间件生成、消息本就可回显，保留其状态码与文案（413 体积超限走 PAYLOAD_TOO_LARGE）。
 */
export function buildFailure(scope: HealthScope, error: unknown): NormalizedFailure<HealthPayload> {
    if (error instanceof HttpInputError) {
        return {
            status: error.status,
            payload: failEnvelope<HealthData, string>(scope.requestId, null, {
                code: error.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST',
                errcode: null,
                message: error.message,
                retryable: false,
            }, buildMeta(scope)),
        }
    }
    return { status: 500, payload: internalEnvelope<HealthData>(scope.requestId, '健康检查异常', buildMeta(scope)) }
}
