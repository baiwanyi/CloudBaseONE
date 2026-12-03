/**
 * 上游响应解析：从未知响应体收窄错误码，供 Token 换取与业务转发共用。
 * 复用约定：用 middleware 的 isRecord 做类型守卫，不依赖具体响应 DTO；缺省值由调用方给出——
 * 业务转发以 0 表示成功，Token 换取以 null 表示未拿到业务码。
 * 关键约束：只接受 number 类型的 errcode，字符串形式不归一，避免上游改格式后被误判为业务错误。
 */
import { isRecord } from '../../../packages/runtime/src/middleware'

/** 从响应体读取错误码，缺失或非数字时返回调用方给定的缺省值 */
export function readErrcode(raw: unknown, fallback: number | null): number | null {
    if (!isRecord(raw)) return fallback
    const errcode = raw['errcode']
    return typeof errcode === 'number' ? errcode : fallback
}
