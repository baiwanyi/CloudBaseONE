/**
 * CloudBase SDK 统一错误体系与重试、脱敏、SSRF 防护工具。
 * 复用约定：各能力模块一致抛出 CloudBaseSdkError，经 withRetry 包装网络与系统类瞬时错误。
 * 关键约束：生产环境错误不暴露堆栈；URL 校验拒绝内网地址；日志脱敏 Token 等敏感头。
 */
import { isProductionEnv } from './env'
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
        this.isProduction = options?.isProduction ?? isProductionEnv()
    }

    /** 序列化为统一响应，生产环境剔除堆栈并泛化明细 */
    toJSON(): CloudBaseErrorResponse {
        const response: CloudBaseErrorResponse = {
            code: this.code,
            category: this.category,
            message: this.isProduction ? '服务器内部错误' : this.message,
        }
        if (!this.isProduction && this.stack) {
            response.stack = this.stack
        }
        return response
    }

    /** 从任意底层错误归一为 SDK 错误，自动推断分类 */
    static from(error: unknown, options?: { isProduction?: boolean }): CloudBaseSdkError {
        if (error instanceof CloudBaseSdkError) {
            return options?.isProduction === undefined
                ? error
                : new CloudBaseSdkError(error.code, error.category, error.message, {
                    isProduction: options.isProduction,
                    cause: error.cause,
                })
        }
        const info = readErrorInfo(error)
        const code = info.code ?? 'UNKNOWN'
        const message = info.message ?? (
            error instanceof Error ? error.message : typeof error === 'string' ? error : '未知错误'
        )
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
    const codeValue = error['code'] ?? error['errorCode'] ?? error['errCode']
    const messageValue = error['message'] ?? error['error'] ?? error['errMsg']
    const statusValue = error['http_code'] ?? error['statusCode'] ?? error['status']
    return {
        code: typeof codeValue === 'string' ? codeValue : undefined,
        message: typeof messageValue === 'string' ? messageValue : undefined,
        httpStatus: typeof statusValue === 'number' ? statusValue : undefined,
    }
}

/** 常见瞬时网络错误码：统一归为 network 以驱动重试与分类 */
export const NETWORK_ERROR_CODES = new Set([
    'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNABORTED',
    'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH',
])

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
    if (NETWORK_ERROR_CODES.has(upper)) return 'network'
    if (upper.startsWith('SYSTEM')) return 'system'
    if (upper.includes('INVALID') || upper.includes('PARAM')) return 'validation'
    return 'unknown'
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
    if (CloudBaseSdkError.is(error)) {
        return isProduction ? '服务器内部错误' : error.toJSON().message
    }
    if (error instanceof Error) return isProduction ? '服务器内部错误' : error.message
    return isProduction ? '服务器内部错误' : '未知错误'
}

