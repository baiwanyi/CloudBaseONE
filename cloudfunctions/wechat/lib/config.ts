/**
 * 公众号函数配置：全函数唯一读取 process.env 的位置，缺失必填项直接抛错。
 * 复用约定：主密钥用于敏感字段加解密，管理密钥用于管理面 Bearer 校验，两者均支持当前/下一双槽轮换。
 * 关键约束：不打印、不回显任何密钥；接口域名只允许官方地址或本地回环；
 * 配置非法时 fail-fast，不带默认凭据继续运行。
 */
import { timingSafeEqual } from 'node:crypto'
import { DEFAULT_API_BASE_URL, DEFAULT_REQUEST_TIMEOUT_MS } from './constants'

/** 令牌获取模式：稳定版优先，普通版作为回落 */
export type TokenMode = 'stable' | 'normal'

/** 公众号函数运行时配置 */
export interface WechatFunctionConfig {
    readonly envId: string
    readonly region: string | null
    readonly apiKey: string | null
    readonly masterKeys: readonly Buffer[]
    readonly adminKeys: readonly string[]
    readonly tokenMode: TokenMode
    readonly requestTimeoutMs: number
    readonly apiBaseUrl: string
    readonly allowedCidrs: readonly string[] | null
    readonly callbackAllowedCidrs: readonly string[] | null
}

/** 读取非空环境变量 */
function readString(name: string): string | null {
    const value = process.env[name]
    if (value === undefined || value.trim().length === 0) return null
    return value.trim()
}

/** 严格解析 32 字节 base64 主密钥：round-trip 不一致视为非法，避免静默忽略脏字符 */
function parseMasterKey(name: string): Buffer {
    const raw = readString(name)
    if (raw === null) throw new Error(`缺少 ${name}`)
    const key = Buffer.from(raw, 'base64')
    if (key.length !== 32 || key.toString('base64') !== raw) {
        throw new Error(`${name} 必须是 32 字节 base64`)
    }
    return key
}

/** 读取主密钥双槽：当前密钥必填，下一密钥可选 */
function readMasterKeys(): readonly Buffer[] {
    const keys = [parseMasterKey('WECHAT_MASTER_KEY')]
    const next = readString('WECHAT_MASTER_KEY_NEXT')
    if (next !== null) keys.push(parseMasterKey('WECHAT_MASTER_KEY_NEXT'))
    return keys
}

/** 读取管理密钥双槽：至少一个且长度不低于 32 */
function readAdminKeys(): readonly string[] {
    const keys = [readString('WECHAT_ADMIN_KEY'), readString('WECHAT_ADMIN_KEY_NEXT')]
        .filter((value): value is string => value !== null)
    if (keys.length === 0) throw new Error('缺少 WECHAT_ADMIN_KEY')
    for (const key of keys) {
        if (key.length < 32) throw new Error('管理密钥长度不得低于 32 位')
    }
    return keys
}

/** 判断 IPv4 段是否合法 */
function isValidIpv4(value: string): boolean {
    const [address, prefix] = value.split('/')
    if (address === undefined) return false
    const octets = address.split('.')
    if (octets.length !== 4) return false
    if (!octets.every((octet) => /^\d{1,3}$/u.test(octet) && Number(octet) <= 255)) return false
    if (prefix === undefined) return true
    return /^\d{1,2}$/u.test(prefix) && Number(prefix) <= 32
}

/** 判断来源规则是否合法：IPv4（可带 /前缀）或 IPv6 精确地址 */
function isValidCidr(value: string): boolean {
    if (isValidIpv4(value)) return true
    return /^[0-9a-fA-F:]{2,45}$/u.test(value) && value.includes(':')
}

/** 解析来源白名单：逗号分隔，非法条目直接报错，避免静默失效 */
function readCidrs(name: string): readonly string[] | null {
    const raw = readString(name)
    if (raw === null) return null
    const values = raw.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
    if (values.length === 0) return null
    for (const value of values) {
        if (!isValidCidr(value)) throw new Error(`${name} 含非法来源规则`)
    }
    return values
}

/** 校验接口域名：只允许官方 HTTPS 地址或本地回环，阻断任意域名注入 */
function readApiBaseUrl(): string {
    const raw = readString('WECHAT_API_BASE')
    if (raw === null) return DEFAULT_API_BASE_URL
    const isOfficial = raw.replace(/\/+$/u, '') === DEFAULT_API_BASE_URL
    const isLocal = ((): boolean => {
        try {
            const parsed = new URL(raw)
            return parsed.protocol === 'http:'
                && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
                && (parsed.port === '' || /^\d+$/u.test(parsed.port))
        } catch {
            return false
        }
    })()
    if (!isOfficial && !isLocal) throw new Error('WECHAT_API_BASE 只允许官方域名或本地回环地址')
    return raw.endsWith('/') ? raw.slice(0, -1) : raw
}

/** 读取超时：必须是 1–60 秒的整数 */
function readTimeoutMs(): number {
    const raw = readString('WECHAT_REQUEST_TIMEOUT_MS')
    if (raw === null) return DEFAULT_REQUEST_TIMEOUT_MS
    const value = Number(raw)
    if (!Number.isInteger(value) || value < 1_000 || value > 60_000) {
        throw new Error('WECHAT_REQUEST_TIMEOUT_MS 必须是 1000–60000 的整数')
    }
    return value
}

/** 读取令牌模式：只接受 stable / normal */
function readTokenMode(): TokenMode {
    const raw = readString('WECHAT_TOKEN_MODE')
    if (raw === null) return 'stable'
    if (raw !== 'stable' && raw !== 'normal') throw new Error("WECHAT_TOKEN_MODE 只能是 'stable' 或 'normal'")
    return raw
}

let cachedConfig: WechatFunctionConfig | null = null

/** 读取配置：进程内缓存，避免热路径重复解析主密钥 */
export function getConfig(): WechatFunctionConfig {
    if (cachedConfig !== null) return cachedConfig
    const envId = readString('CLOUDBASE_ENV_ID')
    if (envId === null) throw new Error('缺少 CLOUDBASE_ENV_ID')
    cachedConfig = {
        envId,
        region: readString('CLOUDBASE_REGION'),
        apiKey: readString('CLOUDBASE_APIKEY'),
        masterKeys: readMasterKeys(),
        adminKeys: readAdminKeys(),
        tokenMode: readTokenMode(),
        requestTimeoutMs: readTimeoutMs(),
        apiBaseUrl: readApiBaseUrl(),
        allowedCidrs: readCidrs('WECHAT_ALLOWED_CIDRS'),
        callbackAllowedCidrs: readCidrs('WECHAT_CALLBACK_ALLOWED_CIDRS'),
    }
    return cachedConfig
}

/** 仅供测试重置配置缓存：环境变量变更后须调用 */
export function resetConfigForTest(): void {
    cachedConfig = null
}

/** 常量时间校验管理密钥：任一槽匹配即通过，长度不同直接判否 */
export function isAdminKeyValid(provided: string): boolean {
    const actual = Buffer.from(provided, 'utf8')
    return getConfig().adminKeys.some((key) => {
        const expected = Buffer.from(key, 'utf8')
        return actual.length === expected.length && timingSafeEqual(actual, expected)
    })
}
