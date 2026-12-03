/**
 * 链式对象访问原语：把「未知值收窄」与「按名调用」集中到一处。
 * 复用约定：service.ts 与 operations.ts 共用本模块，避免多份 invokeMethod 包装各自演化。
 * 关键约束：调用不存在的方法统一抛 CloudBaseSdkError（错误码为 DB_METHOD_NOT_SUPPORTED），
 * 不把底层 SDK 的类型声明差异扩散到业务层。
 */
import { CloudBaseSdkError, invokeMethod, isRecord } from '../../core'

/** 底层链式对象统一以记录形态持有，经动态调用适配 SDK 类型声明差异 */
export type Chain = Record<string, unknown>

/** 将未知值收窄为链式对象 */
export function toChain(value: unknown, label: string): Chain {
    if (!isRecord(value)) {
        throw new CloudBaseSdkError(`DB_INVALID_${label}`, 'database', `${label} 返回结构无效`)
    }
    return value
}

/** 在链式对象上调用指定方法 */
export function call(chain: Chain, method: string, ...args: unknown[]): unknown {
    return invokeMethod(chain, method, args, { code: 'DB_METHOD_NOT_SUPPORTED', category: 'database' })
}
