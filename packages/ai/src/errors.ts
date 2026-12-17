/**
 * AI 错误归一：把官方 SDK 抛出的超时、网络、HTTP、权限与限流错误映射为稳定错误码与分类。
 * 复用约定：分类口径与运行时熔断一致（input/timeout/quota/permission/network/upstream）；
 * 上游错误原文不直接回显，只保留中文固定文案与可重试标记。
 * 关键约束：仅 retryable 错误允许切换备用模型，未知错误不默认重试以避免无效消耗 token；
 * 状态码只从错误对象字段或 HTTP 文案提取，不从调用方输入推断。
 */

/** 错误分类 */
export type AiErrorCategory =
    | 'input'
    | 'timeout'
    | 'quota'
    | 'permission'
    | 'network'
    | 'upstream'
    | 'invalid-json'

/** 构造入参 */
export interface AiServiceErrorInit {
    readonly code: string
    readonly message: string
    readonly category: AiErrorCategory
    readonly retryable: boolean
    readonly model?: string | null
    readonly cause?: unknown
}

/** AI 域错误：所有对外失败都归一到该类型 */
export class AiServiceError extends Error {
    readonly code: string
    readonly category: AiErrorCategory
    readonly retryable: boolean
    readonly model: string | null

    public constructor(init: AiServiceErrorInit) {
        super(init.message, init.cause === undefined ? undefined : { cause: init.cause })
        this.name = 'AiServiceError'
        this.code = init.code
        this.category = init.category
        this.retryable = init.retryable
        this.model = init.model ?? null
    }

    /** 跨 realm 安全判定：只校验形状，不依赖 instanceof */
    static is(error: unknown): error is AiServiceError {
        if (typeof error !== 'object' || error === null) return false
        return 'name' in error && error.name === 'AiServiceError'
            && 'code' in error && 'category' in error && 'retryable' in error
    }
}

/** 错误可读字段：避免直接访问 unknown 上的任意属性 */
interface ErrorLikeFields {
    readonly status?: unknown
    readonly statusCode?: unknown
    readonly httpStatus?: unknown
    readonly code?: unknown
}

/** 收窄错误对象上的状态码与错误码字段 */
function readErrorFields(error: object): ErrorLikeFields {
    const fields = error as ErrorLikeFields
    return {
        status: fields.status,
        statusCode: fields.statusCode,
        httpStatus: fields.httpStatus,
        code: fields.code,
    }
}

/** 取有限数字 */
function firstNumber(...values: readonly unknown[]): number | null {
    for (const value of values) {
        if (typeof value === 'number' && Number.isFinite(value)) return value
    }
    return null
}

/** 提取 HTTP 状态码：优先错误字段，其次三位数字错误码与 HTTP 文案 */
function readStatusCode(fields: ErrorLikeFields, text: string): number | null {
    const numeric = firstNumber(fields.status, fields.statusCode, fields.httpStatus, fields.code)
    if (numeric !== null) return numeric
    if (typeof fields.code === 'string' && /^\d{3}$/u.test(fields.code)) {
        return Number(fields.code)
    }
    const fromHttp = /HTTP\s+(\d{3})/iu.exec(text)
    if (fromHttp?.[1] !== undefined) return Number(fromHttp[1])
    return null
}

/** 构造归一错误 */
function makeError(
    code: string,
    message: string,
    category: AiErrorCategory,
    retryable: boolean,
    model: string | null,
    cause: unknown,
): AiServiceError {
    return new AiServiceError({ code, message, category, retryable, model, cause })
}

/**
 * 把任意上游/SDK 错误归一为 AiServiceError。
 * @param error 捕获到的错误
 * @param model 本次尝试的模型名，用于定位与回退判断
 * @returns 稳定的 AI 域错误
 */
export function normalizeAiError(error: unknown, model: string | null): AiServiceError {
    if (AiServiceError.is(error)) return error
    const name = error instanceof Error ? error.name : ''
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    const fields: ErrorLikeFields = typeof error === 'object' && error !== null ? readErrorFields(error) : {}
    const codeText = typeof fields.code === 'string' ? fields.code : ''
    const text = `${name} ${message} ${codeText}`
    const status = readStatusCode(fields, text)

    if (name === 'TimeoutError' || name === 'AbortError' || /timeout|timed?\s*out|ETIMEDOUT/iu.test(text)) {
        return makeError('AI_TIMEOUT', 'AI 调用超时，请稍后重试', 'timeout', true, model, error)
    }
    if (status === 401 || status === 403 || /AuthFailure|Unauthorized|Forbidden|permission denied|invalid api key|apikey/iu.test(text)) {
        return makeError('AI_PERMISSION_DENIED', 'AI 服务鉴权失败，请检查环境配置与模型权限', 'permission', false, model, error)
    }
    if (status === 400 || status === 422 || /INVALID_PARAM|invalid param/iu.test(text)) {
        return makeError('AI_INPUT_INVALID', 'AI 请求被上游拒绝，请检查调用参数', 'input', false, model, error)
    }
    if (status === 429 || /rate.?limit|too many requests|quota|资源点不足|余额不足/iu.test(text)) {
        return makeError('AI_RATE_LIMITED', 'AI 服务限流或配额不足，请稍后重试', 'quota', true, model, error)
    }
    if (status === 404) {
        return makeError('AI_MODEL_UNAVAILABLE', 'AI 模型不可用或未启用', 'upstream', true, model, error)
    }
    if (status !== null && status >= 500) {
        return makeError('AI_UPSTREAM_ERROR', 'AI 服务暂时不可用，请稍后重试', 'upstream', true, model, error)
    }
    if (/network|econn|enotfound|eai_again|fetch failed|socket|dns/iu.test(text)) {
        return makeError('AI_NETWORK_ERROR', 'AI 服务网络异常，请稍后重试', 'network', true, model, error)
    }
    return makeError('AI_UPSTREAM_ERROR', 'AI 服务调用失败', 'upstream', false, model, error)
}
