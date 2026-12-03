/**
 * 链式代理治理错误：承载公众号治理链路的业务错误码，形状对齐共享包络的 error 子结构。
 * 复用约定：错误码与 wechat 侧 ProxyError 同口径，供 cloudbase 入口归一为同名六字段响应；
 * 本模块只声明错误类型与构造器，不依赖任何具体错误归一实现。
 * 关键约束：限流与幂等冲突必须携带重试秒数；错误文案不得包含请求体、令牌或客户端 IP 明文。
 */

/** 治理错误码：公众号业务链路使用的子集 */
export type GovernanceErrorCode =
    | 'BAD_REQUEST'
    | 'ACTION_UNKNOWN'
    | 'RATE_LIMITED'
    | 'IP_BLOCKED'
    | 'IDEMPOTENCY_KEY_REQUIRED'
    | 'IDEMPOTENT_INFLIGHT'
    | 'CIRCUIT_OPEN'
    | 'UPSTREAM_UNAVAILABLE'
    | 'INTERNAL_ERROR'

/** 治理错误入参 */
export interface GovernanceErrorInit {
    readonly code: GovernanceErrorCode
    readonly message: string
    readonly status?: number
    readonly retryable?: boolean
    readonly retryAfterSeconds?: number
}

/** 治理错误：形状与共享包络一致 */
export class GovernanceError extends Error {
    public readonly code: GovernanceErrorCode
    public readonly status: number
    public readonly retryable: boolean
    public readonly retryAfterSeconds: number | undefined

    public constructor(init: GovernanceErrorInit) {
        super(init.message)
        this.name = 'GovernanceError'
        this.code = init.code
        this.status = init.status ?? defaultStatus(init.code)
        this.retryable = init.retryable ?? false
        this.retryAfterSeconds = init.retryAfterSeconds
    }
}

/** 按错误码取默认 HTTP 状态 */
function defaultStatus(code: GovernanceErrorCode): number {
    if (code === 'BAD_REQUEST' || code === 'IDEMPOTENCY_KEY_REQUIRED') return 400
    if (code === 'ACTION_UNKNOWN') return 404
    if (code === 'IP_BLOCKED') return 403
    if (code === 'RATE_LIMITED' || code === 'IDEMPOTENT_INFLIGHT') return 429
    if (code === 'CIRCUIT_OPEN') return 503
    if (code === 'UPSTREAM_UNAVAILABLE') return 502
    return 500
}

/** 构造限流错误 */
export function governanceLimited(seconds: number, message: string): GovernanceError {
    return new GovernanceError({ code: 'RATE_LIMITED', message, retryable: true, retryAfterSeconds: seconds })
}

/** 构造熔断错误 */
export function governanceCircuitOpen(seconds: number): GovernanceError {
    return new GovernanceError({
        code: 'CIRCUIT_OPEN',
        message: '上游熔断中，请稍后重试',
        retryable: true,
        retryAfterSeconds: seconds,
    })
}
