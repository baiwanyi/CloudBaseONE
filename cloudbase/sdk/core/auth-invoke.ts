/**
 * 认证方法调用收敛：按名取方法、动态调用、解包 { data, error } 并统一重试策略。
 * 复用约定：AuthClient 与 AuthAdmin 共用本函数，差异只在错误码前缀与是否重试，
 * 避免两处各自维护一份「isRecord 收窄 + invokeMethod + unwrapResponse」。
 * 关键约束：写操作必须传 retry=false——重复发码/注册会产生副作用；读操作可安全重试。
 */
import { withRetry } from './errors'
import { invokeMethod, unwrapResponse } from './invoke'
import type { SdkAuth } from './app'

/** 调用选项 */
export interface AuthInvokeOptions {
    /** 方法缺失时的错误码 */
    code: string
    /** 是否对网络/系统错误重试；写操作必须为 false */
    retry: boolean
}

/**
 * 调用 auth 实例的方法并解包响应。
 * @param auth 底层 auth 实例
 * @param method 方法名
 * @param args 方法参数
 * @param options 错误码与重试策略
 * @returns 解包后的 data
 */
export async function invokeAuthMethod<T>(
    auth: SdkAuth,
    method: string,
    args: readonly unknown[],
    options: AuthInvokeOptions,
): Promise<T> {
    const target: Record<string, unknown> = isAuthRecord(auth) ? auth : {}
    const call = (): unknown => invokeMethod(target, method, args, { code: options.code, category: 'auth' })
    const response: unknown = options.retry
        ? await withRetry(() => Promise.resolve(call()))
        : await Promise.resolve(call())
    return unwrapResponse<T>(response, 'auth', true)
}

/** auth 实例必然是对象；用本地收窄避免把 isRecord 的宽松判断扩散到调用点 */
function isAuthRecord(value: SdkAuth): value is SdkAuth & Record<string, unknown> {
    return typeof value === 'object' && value !== null
}
