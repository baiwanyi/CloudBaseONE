/**
 * 云开发统一云函数的请求作用域与响应组装：把两条 HTTP 路由共用的作用域、meta、
 * 成功/失败包络与异常归一收敛到一处，避免六字段包络口径在多处漂移。
 * 复用约定：作用域基础字段来自 middleware 的 createBaseScope；包络一律委托 shared/envelope 构造；
 * 错误归一识别 middleware 的 DeviceAuthError / HttpInputError，其余统一为可配置的通用 500 文案。
 * 关键约束：二次兜底必须由调用方独立构造常量包络，不能复用 mapError 的实现；
 * 本模块不读配置、不执行业务，只做形状收窄与包络组装。
 */
import type { NormalizedFailure } from '../../../packages/runtime/src/shared/error-normalizer'
import { type AuthContext, DeviceAuthError } from '../../../packages/device-auth/src'
import { HttpInputError, createBaseScope, type DispatchResult, type RequestScopeBase, type ScopeSeed } from '../../../packages/runtime/src/middleware'
import { failEnvelope, okEnvelope, type Envelope, type EnvelopeMeta } from '../../../packages/runtime/src/shared/envelope'

/** 路由作用域：在中间件公共字段之上携带客户端标识、动作名与已完成的鉴权结果 */
export interface RouteScope extends RequestScopeBase {
    clientId: string | null
    account: string | null
    action: string
    /** 鉴权结果：由路由级守卫回填，签名通道与会话通道二选一 */
    auth: AuthContext | null
}

/** 带单调时钟起点的作用域：响应组装据此计算耗时 */
export interface TimedScope extends RequestScopeBase {
    readonly startMono: number
}

/** 路由响应包络：错误码为本函数自定义字符串集合 */
export type RoutePayload<TData> = Envelope<TData | null, string>

/** 创建路由作用域：公共字段委托中间件工厂，业务字段给确定性初值 */
export function createRouteScope(seed: ScopeSeed, action: string): RouteScope {
    return { ...createBaseScope(seed), clientId: null, account: null, action, auth: null }
}

/** 组装 meta：耗时取单调时钟，不受系统时钟回拨影响 */
export function buildMeta(scope: TimedScope): EnvelopeMeta {
    return { attempts: 0, durationMs: performance.now() - scope.startMono }
}

/** 组装成功响应 */
export function okResult<TData>(
    scope: TimedScope,
    action: string | null,
    data: TData,
): DispatchResult<RoutePayload<TData>> {
    return { status: 200, payload: okEnvelope<TData, string>(scope.requestId, data, buildMeta(scope), action) }
}

/** 组装显式失败响应：404/405/401 等业务判定分支 */
export function failResult<TData>(
    scope: TimedScope,
    action: string | null,
    status: number,
    code: string,
    message: string,
    retryable = false,
): DispatchResult<RoutePayload<TData>> {
    return {
        status,
        payload: failEnvelope<TData, string>(scope.requestId, action, {
            code,
            errcode: null,
            message,
            retryable,
        }, buildMeta(scope)),
    }
}

/** 异常归一：鉴权与输入错误保留状态码，其余以调用方给出的文案归为 500 */
export function normalizeRouteError<TData>(
    error: unknown,
    scope: TimedScope,
    action: string | null,
    internalMessage: string,
): NormalizedFailure<RoutePayload<TData>> {
    if (DeviceAuthError.is(error)) {
        return {
            status: error.status,
            payload: failEnvelope<TData, string>(scope.requestId, action, {
                code: error.code,
                errcode: null,
                message: error.message,
                retryable: error.retryable,
                ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }),
            }, buildMeta(scope)),
        }
    }
    if (error instanceof HttpInputError) {
        return {
            status: error.status,
            payload: failEnvelope<TData, string>(scope.requestId, action, {
                code: error.status === 405 ? 'METHOD_NOT_ALLOWED' : error.status === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST',
                errcode: null,
                message: error.message,
                retryable: false,
            }, buildMeta(scope)),
        }
    }
    return failResult<TData>(scope, action, 500, 'INTERNAL_ERROR', internalMessage)
}
