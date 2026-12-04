/**
 * IP 地址安全判定：IPv4/IPv6 内网与保留地址识别，供 URL 白名单校验复用。
 * 复用约定：仅接受严格文本格式，IPv6 先解析为 8 组 16 位整数再按 CIDR 前缀判断。
 * 关键约束：【安全设计说明】只做字符串层判定，不解析 DNS 或跟随重定向；真实请求路径须复核解析后的 IP。
 */

/** 严格点分十进制：拒绝前导 0、十六进制与八进制写法 */
function isStrictIpv4Text(ip: string): boolean {
    const parts = ip.split('.')
    return parts.length === 4 && parts.every((part) => /^(0|[1-9][0-9]{0,2})$/u.test(part) && Number(part) <= 255)
}

/** 把 IPv6 文本解析为 8 个 16 位整数，无法解析返回 null */
export function parseIpv6(host: string): number[] | null {
    const address = host.split('%')[0] ?? ''
    const halves = address.split('::')
    if (halves.length > 2) return null
    const left = halves[0] === undefined || halves[0] === '' ? [] : halves[0].split(':')
    const right = halves[1] === undefined || halves[1] === '' ? [] : halves[1].split(':')
    const missing = 8 - left.length - right.length
    if (missing < 0) return null
    const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
    if (groups.length !== 8) return null
    const values = groups.map((group) => Number.parseInt(group, 16))
    return values.some((value) => !Number.isInteger(value) || value < 0 || value > 0xffff)
        ? null
        : values
}

/** 由 IPv6 末两组还原 IPv4 点分十进制 */
function ipv6TailToIpv4(groups: number[]): string {
    const high = groups[6] ?? 0
    const low = groups[7] ?? 0
    return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`
}

/** 判断 IPv6 是否属于内网或保留地址 */
export function isPrivateIpv6(groups: number[]): boolean {
    const [first, second, third, fourth, fifth, sixth] = groups
    if (first === undefined || second === undefined || third === undefined
        || fourth === undefined || fifth === undefined || sixth === undefined) return false
    if (groups.every((group) => group === 0)) return true
    if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true
    if ((first & 0xfe00) === 0xfc00) return true
    if ((first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return true
    if (first === 0x64 && second === 0xff9b) return true
    if (first === 0 && second === 0 && third === 0 && fourth === 0) {
        if (fifth === 0 && sixth === 0xffff) return isPrivateIPv4(ipv6TailToIpv4(groups))
        if (fifth === 0 && sixth === 0) return isPrivateIPv4(ipv6TailToIpv4(groups))
    }
    return false
}

/** 判断 IPv4 是否属于私有/保留网段 */
export function isPrivateIPv4(ip: string): boolean {
    if (!isStrictIpv4Text(ip)) return false
    const parts = ip.split('.')
    const first = Number(parts[0])
    const second = Number(parts[1])
    if (first === 0 || first === 10 || first === 127) return true
    if (first === 192 && (second === 168 || second === 0)) return true
    if (first === 169 && second === 254) return true
    if (first === 172 && second >= 16 && second <= 31) return true
    if (first === 100 && second >= 64 && second <= 127) return true
    if (first === 198 && (second === 18 || second === 19)) return true
    return first >= 224
}

/** 判断主机名是否为内网/保留地址 */
export function isPrivateHost(hostname: string): boolean {
    let host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
    while (host.endsWith('.')) host = host.slice(0, -1)
    if (host === 'localhost' || host === '0.0.0.0') return true
    if (host.includes(':')) {
        const groups = parseIpv6(host)
        return groups === null ? false : isPrivateIpv6(groups)
    }
    return isPrivateIPv4(host)
}
