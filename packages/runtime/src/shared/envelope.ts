/**
 * 跨函数统一的对外响应包络：六字段恒定（ok / requestId / action / data / error / meta）。
 * 复用约定：所有云函数的成功、业务失败、顶层异常分支都通过本模块构造 payload，
 * 错误码用泛型注入——共享层只管形状，不定义任何业务错误码枚举。
 * 关键约束：字段不得各函数自行增删或改名，客户端与插件按此契约解析；
 * 本模块零依赖、无副作用，可被任意函数内联，不得反向引用任何云函数模块。
 */

/** 包络的 meta 子结构：两项恒定，其余按需出现 */
export interface EnvelopeMeta {
    readonly attempts: number
    readonly durationMs: number
    readonly tokenRefreshed?: boolean
    readonly replayed?: boolean
    readonly binary?: boolean
    /** 上游失败分类：链式代理据此写回熔断状态 */
    readonly upstreamKind?: string
    /** 上游微信错误码：链式代理据此判定熔断档位 */
    readonly upstreamErrcode?: number | null
}

/** 包络的 error 子结构：errcode 为 null 表示网络层失败 */
export interface EnvelopeError<TCode extends string = string> {
    readonly code: TCode
    readonly errcode: number | null
    readonly message: string
    readonly retryable: boolean
    readonly retryAfterSeconds?: number
}

/** 统一响应包络：TData 由各函数声明，TCode 为业务错误码联合 */
export interface Envelope<TData = Record<string, unknown> | null, TCode extends string = string> {
    readonly ok: boolean
    readonly requestId: string
    readonly action: string | null
    readonly data: TData
    readonly error: EnvelopeError<TCode> | null
    readonly meta: EnvelopeMeta
}

/** 六字段包络的唯一构造出口：字段集合在此收口，三个公开函数只决定各字段取值 */
function buildEnvelope<TData, TCode extends string>(
    ok: boolean,
    requestId: string,
    action: string | null,
    data: TData,
    error: EnvelopeError<TCode> | null,
    meta: EnvelopeMeta,
): Envelope<TData, TCode> {
    return { ok, requestId, action, data, error, meta }
}

/** 构造成功包络：error 恒为 null */
export function okEnvelope<TData, TCode extends string = string>(
    requestId: string,
    data: TData,
    meta: EnvelopeMeta,
    action: string | null = null,
): Envelope<TData, TCode> {
    return buildEnvelope<TData, TCode>(true, requestId, action, data, null, meta)
}

/** 构造业务失败包络：data 恒为 null */
export function failEnvelope<TData = Record<string, unknown>, TCode extends string = string>(
    requestId: string,
    action: string | null,
    error: EnvelopeError<TCode>,
    meta: EnvelopeMeta,
): Envelope<TData | null, TCode> {
    return buildEnvelope<TData | null, TCode>(false, requestId, action, null, error, meta)
}

/** 构造顶层异常兜底包络：错误码固定 INTERNAL_ERROR，不携带任何内部细节 */
export function internalEnvelope<TData = Record<string, unknown>>(
    requestId: string,
    message: string,
    meta: EnvelopeMeta,
    action: string | null = null,
): Envelope<TData | null, 'INTERNAL_ERROR'> {
    return buildEnvelope<TData | null, 'INTERNAL_ERROR'>(false, requestId, action, null, {
        code: 'INTERNAL_ERROR',
        errcode: null,
        message,
        retryable: false,
    }, meta)
}
