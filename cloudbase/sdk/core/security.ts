/**
 * 请求安全原语：URL 白名单校验、内网地址判定与凭据脱敏。
 * 复用约定：所有校验失败统一抛 CloudBaseSdkError，经既有错误归一映射；
 * 脱敏函数返回新对象，不修改调用方传入的头部记录。
 * 关键约束：仅允许公网 http/https，协议与主机名分别校验；
 * 敏感头名集合为模块级常量，避免每次调用重建，且匹配前统一转小写。
 */
import { CloudBaseSdkError } from './errors'

/** 敏感请求头：键名小写形态命中时一律替换为掩码 */
const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'set-cookie', 'x-tc-authorization', 'x-api-key'])

/** 判断主机名是否为内网/保留地址（SSRF 防护） */
function isPrivateHost(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (host === 'localhost' || host === '::1' || host === '::' || host === '0.0.0.0') return true
    // fc00::/7 与 fe80::/10 只在 IPv6 字面量中成立；不加 ':' 判断会把 fcbank.com 这类公网域名误判为内网
    if (host.includes(':') && (host.startsWith('fe80') || host.startsWith('fc') || host.startsWith('fd'))) return true
    if (host.startsWith('::ffff:')) {
        return isPrivateIPv4(host.slice(7))
    }
    return isPrivateIPv4(host)
}

/** 判断 IPv4 是否属于私有/保留网段 */
function isPrivateIPv4(ip: string): boolean {
    if (ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('0.') || ip.startsWith('127.')) return true
    if (ip.startsWith('169.254.')) return true
    if (ip.startsWith('172.')) {
        const second = Number(ip.split('.')[1])
        return second >= 16 && second <= 31
    }
    if (ip.startsWith('100.')) {
        const second = Number(ip.split('.')[1])
        return second >= 64 && second <= 127
    }
    return false
}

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
    if (isPrivateHost(parsed.hostname)) {
        throw new CloudBaseSdkError('SSRF_BLOCKED', 'validation', '不允许请求内网地址')
    }
}

/** 脱敏请求头：Authorization、Cookie、X-API-Key 等替换为掩码 */
export function sanitizeHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string | string[] | undefined> {
    const result: Record<string, string | string[] | undefined> = {}
    for (const [key, value] of Object.entries(headers)) {
        result[key] = SENSITIVE_HEADERS.has(key.toLowerCase()) ? '***REDACTED***' : value
    }
    return result
}

/** 密钥脱敏：仅保留前后少量字符 */
export function sanitizeSecret(secret: string): string {
    if (secret.length <= 4) return `${secret[0] ?? '*'}***`
    if (secret.length <= 8) return `${secret.slice(0, 2)}****`
    return `${secret.slice(0, 4)}****${secret.slice(-4)}`
}
