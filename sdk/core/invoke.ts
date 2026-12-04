/**
 * 底层 SDK 动态方法调用与响应解包：统一 this 绑定、重试与 error 字段归一。
 * 复用约定：所有服务类经本模块调用底层方法，错误码前缀由各模块通过 options 注入。
 * 关键约束：Reflect.apply 显式绑定接收者，避免解构调用丢失 this；error 字段一律归一为 CloudBaseSdkError。
 */
import { CloudBaseSdkError } from './errors'
import { isFunction, toRecord } from './guards'
import { unwrapData as unwrapDataFromResponse } from './response'
import { withRetry } from './retry'
import type { ErrorCategory } from '../types'

/** 动态调用选项：错误码前缀与分类 */
export interface InvokeOptions {
    /** 方法不支持时的错误码（如 AUTH_METHOD_NOT_SUPPORTED:signOut） */
    code?: string
    /** 错误分类，默认 functions */
    category?: ErrorCategory
}

/** 在目标对象上安全调用指定方法，显式绑定接收者 */
export function invokeMethod(
    target: Record<string, unknown>,
    method: string,
    args: readonly unknown[],
    options?: InvokeOptions,
): unknown {
    const fn = target[method]
    if (!isFunction(fn)) {
        const code = options?.code ?? 'METHOD_NOT_SUPPORTED'
        const category = options?.category ?? 'functions'
        throw new CloudBaseSdkError(`${code}:${method}`, category, `不支持方法 ${method}`)
    }
    return Reflect.apply(fn, target, args)
}

/** 从响应中解包 error 字段；unwrapData 为 true 时同时返回 data */
export function unwrapResponse<T = unknown>(response: unknown, category: ErrorCategory, unwrapData = false): T {
    if (unwrapData) return unwrapDataFromResponse<T>(response, category)
    const record = toRecord(response)
    const error = record['error']
    if (error !== undefined && error !== null) throw CloudBaseSdkError.from(error)
    return response as T
}

/** 带重试的动态调用：网络/系统类错误自动退避 */
export async function invokeWithRetry<T>(
    target: Record<string, unknown>,
    method: string,
    args: readonly unknown[],
    options?: InvokeOptions,
): Promise<T> {
    const result: unknown = await withRetry(() => Promise.resolve(invokeMethod(target, method, args, options)))
    return result as T
}
