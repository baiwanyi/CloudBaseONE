/**
 * 微信域错误：统一承载 errcode、可重试性与失败分类，供上层决定刷新令牌或熔断。
 * 复用约定：只做纯函数分类与文案映射，不访问网络、不读配置；错误实例可跨模块安全判定。
 * 关键约束：message 一律中文且不含上游 errmsg 原文；kind=permission 与 business 不得触发熔断。
 */

/** 失败分类：与运行时的熔断分类口径一致，便于上层直接写回 */
export type WechatFailureKind = 'permission' | 'quota' | 'network' | 'business' | 'input'

/** 构造入参 */
export interface WechatApiErrorInit {
    readonly code: string
    readonly message: string
    readonly errcode?: number | null
    readonly retryable?: boolean
    readonly retryAfterSeconds?: number
    readonly kind?: WechatFailureKind
    readonly cause?: unknown
}

/** 令牌失效类 errcode：调用方应失效缓存并强制刷新一次 */
const TOKEN_INVALID_CODES: ReadonlySet<number> = new Set([40001, 40014, 42001])

/** 权限类 errcode：接口未授权、IP 未白名单、凭据无效，重试无意义 */
const PERMISSION_CODES: ReadonlySet<number> = new Set([40013, 40125, 40164, 48001, 50001])

/** 配额类 errcode：调用频次超限，可等待后重试 */
const QUOTA_CODES: ReadonlySet<number> = new Set([45009, 45011, 45033])

/** errcode 的中文文案：只覆盖常见错误，其余统一为通用文案 */
const ERROR_MESSAGES: ReadonlyMap<number, string> = new Map([
    [40001, '接口调用凭据无效，请重试'],
    [40003, 'OpenID 无效'],
    [40013, 'AppID 无效'],
    [40014, '接口调用凭据不合法'],
    [40125, 'AppSecret 无效'],
    [40164, '调用来源 IP 不在白名单'],
    [42001, '接口调用凭据已过期'],
    [43004, '用户未关注公众号'],
    [44002, '请求体为空'],
    [45009, '接口调用频次超限'],
    [45011, '接口调用频次超限，请稍后重试'],
    [48001, '该接口未授权给当前公众号'],
    [50001, '用户未授权该接口'],
])

/** 微信域错误：所有对外失败都归一到该类型，避免原始错误文本外泄 */
export class WechatApiError extends Error {
    readonly code: string
    readonly errcode: number | null
    readonly retryable: boolean
    readonly retryAfterSeconds: number | undefined
    readonly kind: WechatFailureKind

    constructor(init: WechatApiErrorInit) {
        super(init.message, init.cause === undefined ? undefined : { cause: init.cause })
        this.name = 'WechatApiError'
        this.code = init.code
        this.errcode = init.errcode ?? null
        this.retryable = init.retryable ?? false
        this.retryAfterSeconds = init.retryAfterSeconds
        this.kind = init.kind ?? 'business'
    }

    /** 跨 realm 安全判定：只校验形状，不依赖 instanceof */
    static is(error: unknown): error is WechatApiError {
        if (typeof error !== 'object' || error === null) return false
        return 'name' in error && error.name === 'WechatApiError'
            && 'errcode' in error && 'code' in error && 'kind' in error
    }
}

/** 判断 errcode 是否属于令牌失效 */
export function isTokenInvalidCode(errcode: number | null): boolean {
    return errcode !== null && TOKEN_INVALID_CODES.has(errcode)
}

/** errcode 对应的中文文案；未知错误给通用文案，不回显上游原文 */
export function messageOfErrcode(errcode: number): string {
    return ERROR_MESSAGES.get(errcode) ?? '微信接口调用失败'
}

/** 构造 errcode 错误实例：统一文案、可重试性与可选等待时间，避免分支重复字段 */
function newCodeError(
    errcode: number,
    code: string,
    retryable: boolean,
    kind: WechatFailureKind,
    retryAfterSeconds?: number,
): WechatApiError {
    return new WechatApiError({
        code,
        message: messageOfErrcode(errcode),
        errcode,
        retryable,
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
        kind,
    })
}

/** 把微信 errcode 归一为错误实例：分类、可重试性与等待时间在此一处决定 */
export function fromErrcode(errcode: number): WechatApiError {
    if (TOKEN_INVALID_CODES.has(errcode)) {
        return newCodeError(errcode, 'WECHAT_TOKEN_INVALID', true, 'business')
    }
    if (QUOTA_CODES.has(errcode)) {
        return newCodeError(errcode, 'WECHAT_RATE_LIMITED', true, 'quota', 60)
    }
    if (PERMISSION_CODES.has(errcode)) {
        return newCodeError(errcode, 'WECHAT_UNAUTHORIZED', false, 'permission')
    }
    return newCodeError(errcode, 'WECHAT_API_ERROR', false, 'business')
}
