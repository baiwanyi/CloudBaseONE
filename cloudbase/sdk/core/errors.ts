/**
 * CloudBase SDK 统一错误体系与重试、脱敏、SSRF 防护工具。
 * 复用约定：各能力模块一致抛出 CloudBaseSdkError，经 withRetry 包装网络与系统类瞬时错误。
 * 关键约束：生产环境错误不暴露堆栈；URL 校验拒绝内网地址；日志脱敏 Token 等敏感头。
 */
import { isRecord } from './guards'
import type { CloudBaseErrorResponse, ErrorCategory } from '../types'

export { isFunction, isRecord } from './guards'

/** 统一 SDK 错误：携带业务码、分类与生产脱敏后的安全消息 */
export class CloudBaseSdkError extends Error {
    readonly code: string
    readonly category: ErrorCategory
    private readonly isProduction: boolean

    constructor(
        code: string,
        category: ErrorCategory,
        message: string,
        options?: { isProduction?: boolean; cause?: unknown },
    ) {
        super(message, options?.cause === undefined ? undefined : { cause: options.cause })
        this.name = 'CloudBaseSdkError'
        this.code = code
        this.category = category
        this.isProduction = options?.isProduction ?? process.env.NODE_ENV === 'production'
    }

    /** 序列化为统一响应，生产环境剔除堆栈 */
    toJSON(): CloudBaseErrorResponse {
        const response: CloudBaseErrorResponse = {
            code: this.code,
            category: this.category,
            message: this.message,
        }
        if (!this.isProduction && this.stack) {
            response.stack = this.stack
        }
        return response
    }

    /** 从任意底层错误归一为 SDK 错误，自动推断分类 */
    static from(error: unknown, options?: { isProduction?: boolean }): CloudBaseSdkError {
        if (error instanceof CloudBaseSdkError) {
            return error
        }
        const info = readErrorInfo(error)
        const code = info.code ?? 'UNKNOWN'
        const message = info.message ?? (error instanceof Error ? error.message : '未知错误')
        const category = inferCategory(code, info.httpStatus)
        return new CloudBaseSdkError(code, category, message, {
            isProduction: options?.isProduction,
            cause: error,
        })
    }

    /** 类型守卫 */
    static is(error: unknown): error is CloudBaseSdkError {
        return error instanceof CloudBaseSdkError
    }
}

/** 从未知错误中提取 code、message、http 状态码 */
function readErrorInfo(error: unknown): { code?: string; message?: string; httpStatus?: number } {
    if (!isRecord(error)) {
        return {}
    }
    const codeValue = error['code'] ?? error['errorCode']
    const messageValue = error['message'] ?? error['error']
    const statusValue = error['http_code'] ?? error['statusCode']
    return {
        code: typeof codeValue === 'string' ? codeValue : undefined,
        message: typeof messageValue === 'string' ? messageValue : undefined,
        httpStatus: typeof statusValue === 'number' ? statusValue : undefined,
    }
}

/** 按错误码与 HTTP 状态推断分类 */
function inferCategory(code: string, httpStatus?: number): ErrorCategory {
    const upper = code.toUpperCase()
    if (httpStatus === 401 || httpStatus === 403) return 'permission'
    if (httpStatus === 400 || httpStatus === 404 || httpStatus === 413) return 'validation'
    if (httpStatus === 429 || (httpStatus !== undefined && httpStatus >= 500)) return 'system'
    if (upper.startsWith('AUTH') || upper.includes('LOGIN') || upper.includes('CREDENTIAL')) return 'auth'
    if (upper.startsWith('DATABASE')) return 'database'
    if (upper.startsWith('STORAGE') || upper.startsWith('CDN') || upper.startsWith('COS')) return 'storage'
    if (upper.startsWith('FUNCTION')) return 'functions'
    if (upper.startsWith('AI_')) return 'ai'
    if (upper.includes('PERMISSION') || upper.includes('DENIED')) return 'permission'
    if (upper.includes('TIMEOUT') || upper.includes('NETWORK')) return 'network'
    if (upper.includes('INVALID') || upper.includes('PARAM')) return 'validation'
    return 'unknown'
}

/** 判断错误是否值得重试：仅网络/系统类与常见连接错误 */
function isRetryable(error: unknown): boolean {
    if (CloudBaseSdkError.is(error)) {
        return error.category === 'network' || error.category === 'system'
    }
    if (error instanceof Error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'ECONNREFUSED') {
            return true
        }
        const message = error.message.toLowerCase()
        return message.includes('timeout') || message.includes('econnreset')
    }
    return false
}

/** 指数退避重试选项 */
export interface RetryOptions {
    maxRetries?: number
    initialDelayMs?: number
    maxDelayMs?: number
    shouldRetry?: (error: unknown) => boolean
}

/**
 * 指数退避重试包装器。
 * @param fn 需重试的异步函数
 * @param options 重试策略（默认最多 3 次，仅网络/系统类错误）
 * @returns 函数执行结果；重试耗尽后抛出最后一次错误（统一为 CloudBaseSdkError）
 */
export async function withRetry<T>(fn: () => Promise<T>, options?: RetryOptions): Promise<T> {
    const maxRetries = options?.maxRetries ?? 3
    const initialDelayMs = options?.initialDelayMs ?? 200
    const maxDelayMs = options?.maxDelayMs ?? 10000
    const shouldRetry = options?.shouldRetry ?? isRetryable
    let lastError: unknown

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
            return await fn()
        } catch (error) {
            lastError = error
            if (attempt === maxRetries || !shouldRetry(error)) break
            const delay = Math.min(initialDelayMs * 2 ** attempt, maxDelayMs)
            await new Promise<void>((resolve) => {
                setTimeout(resolve, delay)
            })
        }
    }
    throw CloudBaseSdkError.from(lastError)
}

/** 判断主机名是否为内网/保留地址（SSRF 防护） */
function isPrivateHost(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (host === 'localhost' || host === '::1' || host === '::' || host === '0.0.0.0') return true
    // fc00::/7 与 fe80::/10 只在 IPv6 字面量中成立；不加 ':' 判断会把 fcbank.com 这类公网域名误判为内网
    if (host.includes(':') && (host.startsWith('fe80') || host.startsWith('fc') || host.startsWith('fd'))) return true
    if (host.startsWith('::ffff:')) {
        return isPrivateIPv4(host.slice(7))
    }
    return isPrivateIPv4(host)
}

/** 判断 IPv4 是否属于私有/保留网段 */
function isPrivateIPv4(ip: string): boolean {
    if (ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('0.') || ip.startsWith('127.')) return true
    if (ip.startsWith('169.254.')) return true
    if (ip.startsWith('172.')) {
        const second = Number(ip.split('.')[1])
        return second >= 16 && second <= 31
    }
    if (ip.startsWith('100.')) {
        const second = Number(ip.split('.')[1])
        return second >= 64 && second <= 127
    }
    return false
}

/**
 * 校验 URL 安全性，仅允许公网 http/https。
 * @param url 待校验 URL
 * @throws CloudBaseSdkError 协议非法、格式错误或指向内网时抛出
 */
export function validateUrl(url: string): void {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        throw new CloudBaseSdkError('INVALID_URL', 'validation', 'URL 格式无效')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new CloudBaseSdkError('INVALID_URL_SCHEME', 'validation', `不允许的 URL 协议: ${parsed.protocol}`)
    }
    if (isPrivateHost(parsed.hostname)) {
        throw new CloudBaseSdkError('SSRF_BLOCKED', 'validation', '不允许请求内网地址')
    }
}

/** 脱敏请求头：Authorization、Cookie、X-API-Key 等替换为掩码 */
export function sanitizeHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string | string[] | undefined> {
    const sensitive = new Set(['authorization', 'cookie', 'set-cookie', 'x-tc-authorization', 'x-api-key'])
    const result: Record<string, string | string[] | undefined> = {}
    for (const [key, value] of Object.entries(headers)) {
        result[key] = sensitive.has(key.toLowerCase()) ? '***REDACTED***' : value
    }
    return result
}

/** 密钥脱敏：仅保留前后少量字符 */
export function sanitizeSecret(secret: string): string {
    if (secret.length <= 4) return `${secret[0] ?? '*'}***`
    if (secret.length <= 8) return `${secret.slice(0, 2)}****`
    return `${secret.slice(0, 4)}****${secret.slice(-4)}`
}

/** 判断错误码是否表示资源不存在（兼容字符串与对象形态错误） */
export function isNotFoundErrorCode(error: unknown): boolean {
    if (CloudBaseSdkError.is(error)) {
        const upper = error.code.toUpperCase()
        return upper.includes('NOT_EXIST') || upper.includes('NOT_FOUND') || error.message.toLowerCase().includes('not exist')
    }
    if (isRecord(error)) {
        const code = error['code']
        if (typeof code !== 'string') return false
        const upper = code.toUpperCase()
        return upper.includes('NOT_EXIST') || upper.includes('NOT_FOUND')
    }
    return false
}

/** 获取对外安全消息：生产环境仅返回泛化文案 */
export function getSafeErrorMessage(error: unknown, isProduction: boolean): string {
    if (CloudBaseSdkError.is(error)) return error.toJSON().message
    if (error instanceof Error) return isProduction ? '服务器内部错误' : error.message
    return isProduction ? '服务器内部错误' : '未知错误'
}

/**
 * 将 SDK 的 { data, error } 响应解包：有 error 则抛错，否则返回 data。
 * @param response 底层响应（未知类型，用守卫逐层收窄）
 * @returns 解包后的数据
 * @throws CloudBaseSdkError 响应含 error 时抛出
 */
export function unwrapData<T>(response: unknown, category: ErrorCategory = 'unknown'): T {
    if (!isRecord(response)) {
        throw new CloudBaseSdkError('INVALID_RESPONSE', category, 'SDK 返回结构无效')
    }
    const error = response['error']
    if (isRecord(error)) {
        throw CloudBaseSdkError.from(error)
    }
    return response['data'] as T
}
