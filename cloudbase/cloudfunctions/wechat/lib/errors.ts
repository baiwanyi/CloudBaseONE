/**
 * 错误归一：ProxyError 形状、错误码到 HTTP 状态的映射、微信错误码分类与送达三态判定。
 * 复用约定：平台文案从 messages.ts 读取，微信错误码的官方中文描述从 wechatErrorCodes.ts 查询，
 * 错误分类与入参类型从 types.ts 导入，本文件只保留错误类与构造器逻辑；上游英文 errmsg 一律不透出。
 * 关键约束：`errcode` 为 null 表示网络层失败，需按 delivery 区分「未送达」与「不确定」；
 * 业务失败仍走 HTTP 200 + ok:false，只有传输与准入层的结果占据 4xx/5xx。
 */
import { ConfigInvalidError, ConfigMissingError } from './config'
import {
    NOT_DELIVERED_CODES,
    PERMISSION_CODES,
    PLATFORM_JITTER_CODES,
    QUOTA_CODES,
    QUOTA_RETRY_AFTER_SECONDS,
    STATUS_BY_CODE,
    TOKEN_EXPIRED_CODES,
} from './constants'
import { ERROR_MESSAGES, MSG } from './messageTexts'
import { StoreUnavailableError } from './repository'
import { describeWechatErrorZh } from './upstreamErrorCodes'
import type {
    DeliveryState,
    ErrorClassification,
    ErrorCode,
    ErrorKind,
    ProxyErrorInit,
    ProxyErrorPayload,
} from '../types'
import { HttpInputError } from '../../../packages/runtime/src/middleware'
import { DeviceAuthError } from '../../../packages/wechat-auth/src'
import { CryptoFormatError } from '../../../packages/wechat-auth/src/crypto'

/** 平台统一错误：所有失败分支都收敛到这一个类型，由入口的单一出口渲染 */
export class ProxyError extends Error {
    public readonly code: ErrorCode
    public readonly status: number
    public readonly errcode: number | null
    public readonly retryable: boolean
    public readonly retryAfterSeconds: number | undefined
    public readonly kind: ErrorKind

    public constructor(init: ProxyErrorInit) {
        super(init.message ?? ERROR_MESSAGES[init.code])
        this.name = 'ProxyError'
        this.code = init.code
        this.status = init.status ?? STATUS_BY_CODE[init.code]
        this.errcode = init.errcode ?? null
        this.retryable = init.retryable ?? false
        this.retryAfterSeconds = init.retryAfterSeconds
        this.kind = init.kind ?? defaultKind(init.code)
    }

    /** 转为响应包络里的 error 子结构 */
    public toPayload(): ProxyErrorPayload {
        const payload: ProxyErrorPayload = {
            code: this.code,
            errcode: this.errcode,
            message: this.message,
            retryable: this.retryable,
        }
        return this.retryAfterSeconds === undefined ? payload : { ...payload, retryAfterSeconds: this.retryAfterSeconds }
    }
}

/** 错误码 → 默认 kind */
function defaultKind(code: ErrorCode): ErrorKind {
    switch (code) {
        case 'BAD_REQUEST':
        case 'PAYLOAD_TOO_LARGE':
            return 'input'
        case 'IDEMPOTENCY_KEY_REQUIRED':
        case 'IDEMPOTENT_INFLIGHT':
            return 'idempotency'
        case 'AUTH_INVALID':
        case 'AUTH_REVOKED':
            return 'auth'
        case 'AUTH_FORBIDDEN':
        case 'IP_BLOCKED':
            return 'authz'
        case 'ACTION_UNKNOWN':
        case 'NOT_FOUND':
        case 'METHOD_NOT_ALLOWED':
            return 'routing'
        case 'RATE_LIMITED':
            return 'quota'
        case 'CIRCUIT_OPEN':
            return 'circuit'
        case 'TOKEN_REFRESH_BUSY':
        case 'UPSTREAM_UNAVAILABLE':
            return 'upstream'
        case 'INTERNAL_ERROR':
        case 'CREDENTIAL_INVALID':
        case 'CONFIG_MISSING':
            return 'internal'
        default:
            return 'internal'
    }
}

/**
 * 把任意异常归一到 ProxyError：配置、存储、鉴权与输入错误各有专属错误码，
 * 其余未知异常统一为内部错误，避免原始堆栈或第三方错误文案外泄。
 */
export function toProxyError(error: unknown): ProxyError {
    if (error instanceof ProxyError) {
        return error
    }
    if (error instanceof DeviceAuthError) {
        return new ProxyError({
            code: error.code,
            message: error.message,
            status: error.status,
            retryable: error.retryable,
            ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }),
            kind: error.kind,
        })
    }
    if (error instanceof ConfigMissingError || error instanceof ConfigInvalidError) {
        return new ProxyError({ code: 'CONFIG_MISSING', message: MSG.common.configMissing })
    }
    if (error instanceof CryptoFormatError) {
        return new ProxyError({ code: 'CONFIG_MISSING', message: MSG.common.configFormat })
    }
    if (error instanceof StoreUnavailableError) {
        return internalError(MSG.common.storeUnavailable)
    }
    if (error instanceof HttpInputError) {
        if (error.status === 405) {
            return new ProxyError({ code: 'METHOD_NOT_ALLOWED', message: error.message })
        }
        return error.status === 413 ? payloadTooLarge(error.message) : badRequest(error.message)
    }
    return internalError(MSG.common.internal)
}

/** 请求结构非法（400） */
export function badRequest(message: string): ProxyError {
    return new ProxyError({ code: 'BAD_REQUEST', message, kind: 'input' })
}

/** 未认证或凭据失效（401） */
export function authInvalid(message: string): ProxyError {
    return new ProxyError({ code: 'AUTH_INVALID', message, kind: 'auth' })
}

/** 已认证但无权限（403） */
export function authForbidden(message: string): ProxyError {
    return new ProxyError({ code: 'AUTH_FORBIDDEN', message, kind: 'authz' })
}

/** 请求体或文件超限（413） */
export function payloadTooLarge(message: string): ProxyError {
    return new ProxyError({ code: 'PAYLOAD_TOO_LARGE', message, kind: 'input' })
}

/** 限流或配额耗尽（429），带 Retry-After 语义 */
export function rateLimited(retryAfterSeconds: number, message?: string): ProxyError {
    return new ProxyError({
        code: 'RATE_LIMITED',
        ...(message === undefined ? {} : { message }),
        retryable: true,
        retryAfterSeconds,
        kind: 'quota',
    })
}

/** 来源地址被封禁（403）：只对未通过认证的请求生效 */
export function ipBlocked(retryAfterSeconds: number): ProxyError {
    return new ProxyError({
        code: 'IP_BLOCKED',
        message: ERROR_MESSAGES.IP_BLOCKED,
        retryable: true,
        retryAfterSeconds,
        kind: 'authz',
    })
}

/** 熔断中（503）：不向上游发请求，也不扣配额 */
export function circuitOpen(retryAfterSeconds: number): ProxyError {
    return new ProxyError({
        code: 'CIRCUIT_OPEN',
        message: MSG.common.circuitTemporary,
        retryable: true,
        retryAfterSeconds,
        kind: 'circuit',
    })
}

/** 平台内部故障（500） */
export function internalError(message: string, kind: ErrorKind = 'internal'): ProxyError {
    return new ProxyError({ code: 'INTERNAL_ERROR', message, kind })
}

/**
 * 上游业务错误：转发成功、微信返回非 0 errcode，故走 HTTP 200 + ok:false。
 * retryable 由 classifyErrcode 决定，此处只负责形状。
 */
export function upstreamError(
    errcode: number | null,
    classification: ErrorClassification,
    message?: string,
): ProxyError {
    return new ProxyError({
        code: 'UPSTREAM_UNAVAILABLE',
        status: 200,
        errcode,
        message: message ?? (errcode === null ? ERROR_MESSAGES.UPSTREAM_UNAVAILABLE : describeErrcode(errcode)),
        retryable: classification.retryable,
        ...(classification.retryAfterSeconds === undefined
            ? {}
            : { retryAfterSeconds: classification.retryAfterSeconds }),
        kind: classification.kind,
    })
}

/** 取微信错误码的官方中文描述，未登记时回退到带码值的兜底文案 */
export function describeErrcode(errcode: number): string {
    return describeWechatErrorZh(errcode) ?? MSG.fallbackWechatHint(errcode)
}

/**
 * 分类微信错误码。
 * delivery 为 delivered 时按 errcode 判定；errcode 为 null 的网络失败按 delivery 判定——
 * notDelivered 一定可重试，uncertain 只能由幂等动作重试（该叠加判断在 forward 层完成）。
 */
export function classifyErrcode(errcode: number | null, delivery: DeliveryState): ErrorClassification {
    if (errcode === null) {
        // 未拿到业务码时只有「已送达」才确定不可重试；notDelivered 与 uncertain 都按网络失败处理
        return { retryable: delivery !== 'delivered', refreshToken: false, kind: 'network' }
    }
    if (TOKEN_EXPIRED_CODES.has(errcode)) {
        return { retryable: true, refreshToken: true, kind: 'upstream' }
    }
    if (PLATFORM_JITTER_CODES.has(errcode)) {
        return { retryable: true, refreshToken: false, kind: 'upstream' }
    }
    if (QUOTA_CODES.has(errcode)) {
        return { retryable: false, refreshToken: false, kind: 'quota', retryAfterSeconds: QUOTA_RETRY_AFTER_SECONDS }
    }
    if (PERMISSION_CODES.has(errcode)) {
        return { retryable: false, refreshToken: false, kind: 'upstream' }
    }
    return { retryable: false, refreshToken: false, kind: 'upstream' }
}

/** 从异常里取 Node 错误码：fetch 抛出的 TypeError 把原始码放在 cause 上 */
function readErrorCode(error: unknown): string | null {
    if (typeof error !== 'object' || error === null) {
        return null
    }
    const direct = (error as { code?: unknown }).code
    if (typeof direct === 'string') {
        return direct
    }
    const cause = (error as { cause?: unknown }).cause
    if (typeof cause === 'object' && cause !== null) {
        const causeCode = (cause as { code?: unknown }).code
        if (typeof causeCode === 'string') {
            return causeCode
        }
    }
    return null
}

/** 异常是否为主动中止（超时） */
function isAbortError(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) {
        return false
    }
    const name = (error as { name?: unknown }).name
    return name === 'AbortError' || name === 'TimeoutError'
}

/**
 * 判定送达状态。
 * DNS / 连接拒绝 / TLS 握手失败说明请求没进上游业务逻辑（notDelivered，可安全重试）；
 * 读到响应即 delivered；主动中止、连接中断、响应不是 JSON 属 uncertain（非幂等动作不得重试）。
 */
export function classifyDelivery(error: unknown): DeliveryState {
    if (isAbortError(error)) {
        return 'uncertain'
    }
    const code = readErrorCode(error)
    if (code === null) {
        return 'uncertain'
    }
    if (NOT_DELIVERED_CODES.has(code)) {
        return 'notDelivered'
    }
    return 'uncertain'
}
