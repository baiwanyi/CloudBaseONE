/**
 * 指数退避重试：仅对网络与系统类瞬时错误自动重试，写操作由调用方决定是否开启。
 * 复用约定：错误分类与归一复用 errors.ts 的 CloudBaseSdkError / isRetryable 口径；
 * 本模块只编排「执行 → 判定 → 退避 → 重试」，不感知任何业务能力。
 * 关键约束：重试耗尽后统一抛出 CloudBaseSdkError，避免底层错误原文外泄；
 * 退避上限受 maxDelayMs 约束，重试次数由 maxRetries 明确封顶。
 */
import { CloudBaseSdkError } from './errors'

/** 判断错误是否值得重试：仅网络/系统类与常见连接错误 */
export function isRetryable(error: unknown): boolean {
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
