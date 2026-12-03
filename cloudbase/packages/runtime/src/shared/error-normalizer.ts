/**
 * 统一错误归一：把「任意异常 → 状态码 + 响应载荷」收敛为一处，并保证归一本身不再抛。
 * 复用约定：业务只提供 mapError（业务错误码映射）与 fallback（兜底构造），
 * 由本模块负责二次兜底——归一函数抛错时改走 fallback，绝不让异常逃逸出 handler。
 * 关键约束：返回的函数必须同步返回且不再抛出，否则工厂的 catch 分支会二次逃逸，
 * 导致平台返回非包络的 500；mapError 内不得做 I/O 或读取配置。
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
 * mapError 抛错时退到 fallback；fallback 由调用方保证同步、无副作用且不抛（通常是返回常量的纯函数），
 * 因此归一过程不会因业务映射失败而向上抛错。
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
