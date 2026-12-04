/**
 * NoSQL 实时监听包装：归一化监听回调并封装可关闭句柄。
 * 复用约定：QueryBuilder 与 DocumentHandle 的 watch 统一复用本模块，保持回调语义一致。
 * 关键约束：close 必须显式绑定底层句柄的 this；onError 缺省时以空实现兜底。
 */
import type { RealtimeChange, RealtimeListener, RealtimeWatchOptions } from '../../types'
import { CloudBaseSdkError, invokeMethod, isFunction, isRecord } from '../../core'

/** 底层链式对象形态 */
type Chain = Record<string, unknown>

/** 归一化监听选项 */
function toWatchOptions<T>(options: RealtimeWatchOptions<T>): {
    onChange: (change: unknown) => void
    onError: (error: unknown) => void
} {
    return {
        onChange: (change: unknown): void => {
            if (!isRecord(change)) return
            const docs = Array.isArray(change['docs']) ? change['docs'].filter(isRecord) : []
            const docChanges = change['docChanges']
            options.onChange({
                docs: docs as T[],
                ...(docChanges === undefined ? {} : { docChanges: docChanges as RealtimeChange<T>['docChanges'] }),
            })
        },
        onError: (error: unknown): void => {
            if (options.onError) options.onError(error)
        },
    }
}

/**
 * 在链式对象上开启实时监听并返回可关闭句柄。
 * @param chain 已配置好的查询/文档链式对象
 * @param options 变化与错误回调
 * @returns 可调用 close 释放长连接的监听器
 */
export function createRealtimeListener<T = Record<string, unknown>>(
    chain: Chain,
    options: RealtimeWatchOptions<T>,
): RealtimeListener {
    const created: unknown = invokeMethod(chain, 'watch', [toWatchOptions(options)], {
        code: 'DB_METHOD_NOT_SUPPORTED',
        category: 'database',
    })
    const handle: Chain = isRecord(created) ? created : {}
    let isClosed = false
    return {
        close: (): void => {
            if (isClosed) return
            const close = handle['close']
            if (!isFunction(close)) {
                throw new CloudBaseSdkError('DB_LISTENER_CLOSE_UNAVAILABLE', 'database', '底层监听句柄不支持 close')
            }
            Reflect.apply(close, handle, [])
            isClosed = true
        },
    }
}
