/**
 * 存储方法调用收敛：按名取方法、动态调用、解包 { data, error } 并统一异常归一。
 * 复用约定：StorageService 与 StorageBucket 共用本函数，差异只在调用目标、错误码文案
 * 与「遇到 error 是否抛错」的开关，避免两份几乎相同的 try/catch 各自演化。
 * 关键约束：写操作（上传/删除）不重试，仅只读操作可开启 retry；底层 error 默认抛出，
 * 避免被解包成 undefined 后丢失原始错误码。
 */
import { CloudBaseSdkError, isFunction, isRecord, withRetry } from '../../core'

/** 调用选项 */
export interface StorageInvokeOptions {
    /** 方法缺失时的错误码前缀 */
    code: string
    /** 是否对网络/系统错误重试，默认 false；仅只读操作开启 */
    retry?: boolean
    /** 遇到 { error } 时是否抛错，默认 true */
    throwOnError?: boolean
    /** 方法缺失时的错误文案，默认按方法名生成 */
    unsupportedMessage?: string
}

/**
 * 调用底层 storage 对象的方法并归一结果。
 * @param target 已解析的存储对象或桶对象
 * @param method 方法名
 * @param args 方法参数
 * @param options 重试与抛错开关
 * @returns 解包后的 data
 */
export async function invokeStorageMethod<T>(
    target: Record<string, unknown>,
    method: string,
    args: readonly unknown[],
    options: StorageInvokeOptions,
): Promise<T> {
    const fn = target[method]
    if (!isFunction(fn)) {
        throw new CloudBaseSdkError(
            `${options.code}:${method}`,
            'storage',
            options.unsupportedMessage ?? `当前 SDK 版本不支持 ${method}`,
        )
    }
    const call = (): Promise<unknown> => Promise.resolve(Reflect.apply(fn, target, args))
    try {
        const result: unknown = options.retry === true ? await withRetry(call) : await call()
        if (isRecord(result) && isRecord(result['error']) && options.throwOnError !== false) {
            throw CloudBaseSdkError.from(result['error'])
        }
        // 官方 v3 返回 { data, error }，此处统一解包为 data；直接返回结果时原样透传
        return (isRecord(result) && 'data' in result ? result['data'] : result) as T
    } catch (error) {
        if (CloudBaseSdkError.is(error)) throw error
        throw CloudBaseSdkError.from(error)
    }
}
