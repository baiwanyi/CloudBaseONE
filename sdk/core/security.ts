/**
 * 请求安全原语：URL 白名单校验、内网地址判定与凭据脱敏。
 * 复用约定：所有校验失败统一抛 CloudBaseSdkError；脱敏函数返回新对象，不修改调用方传入的头部记录。
 * 关键约束：仅允许公网 http/https 的 80/443 端口；IPv4/IPv6 内网与保留地址、尾部点域名一律拒绝。
 * 【安全设计说明】本函数仅做字符串层 SSRF 初筛，不解析 DNS 或跟随重定向；真实请求路径须复核解析后的 IP。
 */
import { CloudBaseSdkError } from './errors'
import { isPrivateHost } from './ip'

/** 敏感请求头：键名裁剪空白并转小写后命中时一律替换为掩码 */
const SENSITIVE_HEADERS = new Set([
    'authorization', 'proxy-authorization', 'authentication',
    'cookie', 'set-cookie', 'x-tc-authorization', 'x-api-key', 'api-key',
    'x-auth-token', 'x-access-token', 'x-refresh-token', 'x-csrf-token',
    'x-xsrf-token', 'x-session-token', 'x-cloudbase-token', 'token',
])

/**
 * 校验 URL 安全性，仅允许公网 http/https。
 * @param url 待校验 URL
 * @throws CloudBaseSdkError 协议非法、格式错误或指向内网时抛出
 */
export function validateUrl(url: string): void {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        throw new CloudBaseSdkError('INVALID_URL', 'validation', 'URL 格式无效')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new CloudBaseSdkError('INVALID_URL_SCHEME', 'validation', `不允许的 URL 协议: ${parsed.protocol}`)
    }
    if (parsed.username !== '' || parsed.password !== '') {
        throw new CloudBaseSdkError('INVALID_URL', 'validation', 'URL 不得包含用户名或密码')
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
        throw new CloudBaseSdkError('INVALID_URL_PORT', 'validation', `不允许的 URL 端口: ${parsed.port}`)
    }
    if (isPrivateHost(parsed.hostname)) {
        throw new CloudBaseSdkError('SSRF_BLOCKED', 'validation', '不允许请求内网地址')
    }
}

/** 脱敏请求头：Authorization、Cookie、X-API-Key 等替换为掩码，数组值保持数组形状 */
export function sanitizeHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string | string[] | undefined> {
    const result: Record<string, string | string[] | undefined> = {}
    for (const [key, value] of Object.entries(headers)) {
        if (!SENSITIVE_HEADERS.has(key.trim().toLowerCase())) {
            result[key] = value
            continue
        }
        result[key] = value === undefined
            ? undefined
            : Array.isArray(value) ? value.map(() => '***REDACTED***') : '***REDACTED***'
    }
    return result
}

/** 密钥脱敏：16 位及以下完全遮蔽，更长密钥仅保留前后各 4 位 */
export function sanitizeSecret(secret: string): string {
    if (secret.length <= 16) return '****'
    return `${secret.slice(0, 4)}****${secret.slice(-4)}`
}
