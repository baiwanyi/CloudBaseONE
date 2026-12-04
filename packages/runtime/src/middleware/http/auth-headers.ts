/**
 * 认证头解析：Bearer 令牌提取与 User-Agent 裁剪。
 * 复用约定：本模块只做语法解析，不判断令牌是否有效，也不产生业务错误——「缺失」与「畸形」
 * 的区分交给调用方映射成自己的错误码，避免中间件绑定业务文案。
 * 关键约束：解析结果不得写入日志；UA 只用于设备列表展示与审计，禁止参与任何鉴权判断。
 */

/** Bearer 令牌匹配：scheme 大小写不敏感，令牌不得含空白 */
const BEARER_PATTERN = /^Bearer\s+(\S+)$/i

/** Bearer 令牌长度上限：超长令牌不进入后续摘要/HMAC 计算，防资源消耗 */
const MAX_BEARER_TOKEN_LENGTH = 512

/** User-Agent 默认截断长度：超长 UA 会把日志字段撑大 */
const DEFAULT_USER_AGENT_MAX_LENGTH = 120

/**
 * 从 Authorization 头解析 Bearer 令牌。
 * 头缺失、scheme 不符或令牌为空一律返回 null，由调用方决定错误码与文案。
 */
export function extractBearerToken(authorization: string | undefined): string | null {
    if (authorization === undefined) {
        return null
    }
    const matched = BEARER_PATTERN.exec(authorization.trim())
    const token = matched?.[1]
    return token !== undefined && token.length <= MAX_BEARER_TOKEN_LENGTH ? token : null
}

/** 读取 User-Agent 并截断：仅用于展示与审计，不参与鉴权 */
export function readUserAgent(headers: Record<string, string>, maxLength = DEFAULT_USER_AGENT_MAX_LENGTH): string {
    const userAgent = headers['user-agent']
    if (userAgent === undefined) {
        return ''
    }
    return userAgent.slice(0, maxLength)
}
