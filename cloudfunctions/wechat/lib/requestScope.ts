/**
 * 请求作用域与响应组装：贯穿一次调用的可变上下文，以及统一六字段包络的两个出口。
 * 复用约定：作用域只装日志与响应需要的元数据，不承载业务数据；成功与失败包络一律委托
 * shared/envelope 构造，入口与各处理器只传 requestId / action / data / error / meta。
 * 关键约束：作用域中的客户端标识、账号与动作由各鉴权或解析阶段回填，渲染响应时可能仍是 null；
 * 响应组装不得手写包络字段，避免六字段契约在多个处理器间漂移。
 */
import type { DispatchResult } from '../../../packages/runtime/src/middleware'
import type { ErrorCode, ProxyResponse, ProxyResponseMeta } from '../types'
import type { ProxyError } from './errors'
import { failEnvelope, okEnvelope } from '../../../packages/runtime/src/shared/envelope'

/** 请求范围：贯穿本次调用的可变上下文，供日志与响应 meta 使用 */
export interface RequestScope {
    readonly requestId: string
    readonly startedAt: number
    clientIp: string | null
    clientId: string | null
    account: string | null
    action: string | null
    actionMismatch: boolean
    bodyBytes: number
    bodyDigest: string
    attempts: number
    tokenRefreshed: boolean
}

/** 组装成功响应：包络由 shared 统一构造 */
export function okResult(
    requestId: string,
    action: string | null,
    data: Record<string, unknown> | null,
    meta: ProxyResponseMeta,
): DispatchResult<ProxyResponse> {
    return { status: 200, payload: okEnvelope<Record<string, unknown> | null, ErrorCode>(requestId, data, meta, action) }
}

/** 组装失败响应：状态码取自业务错误，包络同样由 shared 构造 */
export function failResult(
    requestId: string,
    action: string | null,
    error: ProxyError,
    meta: ProxyResponseMeta,
): DispatchResult<ProxyResponse> {
    return {
        status: error.status,
        payload: failEnvelope<Record<string, unknown>, ErrorCode>(requestId, action, error.toPayload(), meta),
    }
}
