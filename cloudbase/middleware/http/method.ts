/**
 * 请求方法校验：把「某路径只接受哪些方法」的判定收敛为一次断言。
 * 复用约定：方法不匹配统一抛 HttpInputError(405)，由业务在错误归一阶段映射为业务错误码
 * METHOD_NOT_ALLOWED；文案可由调用方覆盖，从而保持各端点既有提示逐字不变。
 * 关键约束：只做大小写归一后的集合判断，不解析路径、不做授权；必须在任何读写操作之前调用。
 */
import { HttpInputError } from '../errors'

/**
 * 断言请求方法在允许集合内。
 * 不匹配时抛 405 输入错误；文案缺省由允许集合拼成，如「该路径只接受 GET 或 POST」。
 */
export function assertMethodAllowed(method: string, allowed: readonly string[], message?: string): void {
    const normalized = method.toUpperCase()
    for (const candidate of allowed) {
        if (normalized === candidate.toUpperCase()) {
            return
        }
    }
    throw new HttpInputError(message ?? `该路径只接受 ${allowed.join(' 或 ')}`, 405)
}
