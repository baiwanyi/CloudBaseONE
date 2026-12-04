/**
 * 来源准入判定：支持 IPv4 精确地址、IPv4 CIDR 与 IPv6 精确地址。
 * 复用约定：来源 IP 规范化委托 runtime 的 normalizeIp，本模块只做白名单匹配。
 * 关键约束：规则为空视为不启用准入；有规则但来源 IP 缺失时 fail-closed，不放行匿名来源。
 */
import { normalizeIp } from '../../../packages/runtime/src/middleware'

/** IPv4 转 32 位整数：非法输入返回 null */
function ipv4ToInt(value: string): number | null {
    const octets = value.split('.')
    if (octets.length !== 4) return null
    let result = 0
    for (const octet of octets) {
        if (!/^\d{1,3}$/u.test(octet)) return null
        const part = Number(octet)
        if (part > 255) return null
        result = result * 256 + part
    }
    return result
}

/** 判断来源 IP 是否命中单条规则 */
function matchesRule(ip: string, rule: string): boolean {
    const normalizedIp = normalizeIp(ip)
    if (normalizedIp === null) return false
    const normalizedRule = rule.trim()
    if (normalizedRule.includes('/')) {
        const [address, prefixRaw] = normalizedRule.split('/')
        if (address === undefined || prefixRaw === undefined) return false
        const base = ipv4ToInt(address)
        const target = ipv4ToInt(normalizedIp)
        const prefix = Number(prefixRaw)
        if (base === null || target === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false
        const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
        return (base & mask) === (target & mask)
    }
    return normalizedIp === normalizeIp(normalizedRule)
}

/**
 * 判断来源是否放行：规则为空表示不启用准入；来源缺失时拒绝。
 */
export function isIpAllowed(ip: string | null, rules: readonly string[] | null): boolean {
    if (rules === null || rules.length === 0) return true
    if (ip === null || ip.length === 0) return false
    return rules.some((rule) => matchesRule(ip, rule))
}
