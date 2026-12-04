/**
 * 统一错误归一：把「任意异常 → 状态码 + 响应载荷」收敛为一处。
 * 复用约定：业务只提供 mapError（业务错误码映射）与 fallback（兜底构造），
 * 本模块在 mapError 抛错时改走 fallback；fallback 的健壮性由调用方保证。
 * 关键约束：mapError 内不得做 I/O 或读取配置，fallback 必须是无副作用的纯函数；
 * 若两者都抛错，异常由入口工厂 normalizeFailure 的二次兜底接管，不会返回非包络响应。
 */

/** 归一结果：状态码与业务载荷分离，由出口统一序列化 */
export interface NormalizedFailure<TPayload> {
    readonly status: number
    readonly payload: TPayload
}

/** 归一器选项：scope 为工厂传入的请求作用域，用于携带 requestId 等标识 */
export interface EnvelopeNormalizerOptions<TPayload, TScope> {
    /** 业务错误映射：识别业务错误类型并给出对应状态码与包络 */
    readonly mapError: (error: unknown, scope: TScope) => NormalizedFailure<TPayload>
    /** 兜底构造：mapError 未覆盖或自身抛错时使用 */
    readonly fallback: (error: unknown, scope: TScope) => NormalizedFailure<TPayload>
}

/**
 * 创建错误归一器。
 * mapError 抛错时退到 fallback；fallback 由调用方保证同步、无副作用且不抛（通常是返回常量的纯函数）。
 * 两者都失败时由入口工厂的二次兜底接管。
 */
export function createEnvelopeNormalizer<TPayload, TScope>(
    options: EnvelopeNormalizerOptions<TPayload, TScope>,
): (error: unknown, scope: TScope) => NormalizedFailure<TPayload> {
    return (error: unknown, scope: TScope): NormalizedFailure<TPayload> => {
        try {
            return options.mapError(error, scope)
        } catch {
            return options.fallback(error, scope)
        }
    }
}
