/**
 * 配置解析与冻结：全仓唯一读取 process.env 的地方，启动期完成校验后不可变更。
 * 复用约定：只依赖 Node 内置能力，不依赖任何业务模块；缺项或形状非法时抛本模块自有错误，
 * 由入口统一映射为 CONFIG_MISSING，避免 config 反向依赖 errors。
 * 关键约束：CLOUDBASE_* 为平台通用参数，WECHAT_* 为微信业务参数；只校验形状与存在，
 * 绝不记录或回显取值；主密钥支持「当前 + 下一个」双槽为轮换留出分支；云函数侧 envId
 * 可缺省（由 SDK 的 SYMBOL_CURRENT_ENV 自动识别当前环境），仅运维模式强制要求。
 */
import {
    DEFAULT_LOG_RETENTION_DAYS,
    DEFAULT_MAX_ATTEMPTS,
    DEFAULT_MAX_BODY_BYTES,
    DEFAULT_REFRESH_LOCK_TIMEOUT_MS,
    DEFAULT_SIGNATURE_WINDOW_SECONDS,
    DEFAULT_TIMEOUT_MS,
    DEFAULT_UPLOAD_TIMEOUT_MS,
    DEFAULT_WECHAT_API_ORIGIN,
    DEFAULT_WECHAT_MAX_MEDIA_BYTES,
    DEFAULT_WECHAT_TOKEN_EARLY_REFRESH_SECONDS,
    LOCAL_MOCK_ORIGIN,
} from './constants'
import { MSG } from './messageTexts'
import type { ProxyConfig } from '../types'
import { CryptoFormatError, parseMasterKey } from '../../../packages/wechat-auth/src/crypto'

/** 必填配置缺失 */
export class ConfigMissingError extends Error {
    public constructor(name: string) {
        super(MSG.config.missing(name))
        this.name = 'ConfigMissingError'
    }
}

/** 配置形状非法 */
export class ConfigInvalidError extends Error {
    public constructor(name: string, reason: string) {
        super(MSG.config.invalid(name, reason))
        this.name = 'ConfigInvalidError'
    }
}

let cachedConfig: ProxyConfig | null = null

/** 读取字符串配置：空串视同未设置 */
function readString(name: string): string | null {
    const value = process.env[name]
    if (value === undefined) {
        return null
    }
    const trimmed = value.trim()
    return trimmed === '' ? null : trimmed
}

/** 读取正整数配置 */
function readPositiveInt(name: string, fallback: number): number {
    const raw = readString(name)
    if (raw === null) {
        return fallback
    }
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new ConfigInvalidError(name, MSG.config.positiveInt)
    }
    return parsed
}

/** 读取布尔配置：只接受 true / false / 1 / 0 */
function readBoolean(name: string, fallback: boolean): boolean {
    const raw = readString(name)
    if (raw === null) {
        return fallback
    }
    const normalized = raw.toLowerCase()
    if (normalized === 'true' || normalized === '1') {
        return true
    }
    if (normalized === 'false' || normalized === '0') {
        return false
    }
    throw new ConfigInvalidError(name, MSG.config.boolean)
}

/** 读取 CORS 来源白名单：逗号分隔的精确来源，空串表示关闭；`*` 在部署期即判非法 */
function readCorsOrigins(): readonly string[] {
    const raw = readString('CLOUDBASE_CORS_ORIGINS')
    if (raw === null) {
        return Object.freeze([])
    }
    const origins = raw.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
    if (origins.includes('*')) {
        throw new ConfigInvalidError('CLOUDBASE_CORS_ORIGINS', MSG.config.corsWildcard)
    }
    for (const origin of origins) {
        if (!/^https?:\/\/[^\s/?#]+$/i.test(origin)) {
            throw new ConfigInvalidError('CLOUDBASE_CORS_ORIGINS', MSG.config.corsOrigin)
        }
    }
    return Object.freeze(origins)
}

/** 读取微信 token 模式：只允许 standard / stable */
function readWechatTokenMode(): 'standard' | 'stable' {
    const raw = readString('WECHAT_TOKEN_MODE')
    if (raw === null) {
        return 'standard'
    }
    if (raw === 'standard' || raw === 'stable') {
        return raw
    }
    throw new ConfigInvalidError('WECHAT_TOKEN_MODE', MSG.config.tokenMode)
}

/** 读取内部票据共享密钥：与 cloudbase 函数一致，缺失即拒绝链式调用 */
function readInternalSecret(): string {
    const secret = readString('CLOUDBASE_INTERNAL_SECRET')
    if (secret === null) {
        throw new ConfigMissingError('CLOUDBASE_INTERNAL_SECRET')
    }
    if (secret.length < 32) {
        throw new ConfigInvalidError('CLOUDBASE_INTERNAL_SECRET', MSG.config.invalid('CLOUDBASE_INTERNAL_SECRET', '至少 32 个字符'))
    }
    return secret
}

/** 读取内部票据有效期：非法值直接抛错 */
function readTicketTtlMs(): number {
    const raw = readString('CLOUDBASE_TICKET_TTL_MS')
    if (raw === null) {
        return 30_000
    }
    const value = Number(raw)
    if (!Number.isInteger(value) || value <= 0) {
        throw new ConfigInvalidError('CLOUDBASE_TICKET_TTL_MS', MSG.config.positiveInt)
    }
    return value
}

/** 解析主密钥双槽：当前密钥必填，下一个密钥可选 */
function readMasterKeys(): readonly Buffer[] {
    const current = readString('CLOUDBASE_MASTER_KEY')
    if (current === null) {
        throw new ConfigMissingError('CLOUDBASE_MASTER_KEY')
    }
    const keys: Buffer[] = [parseMasterKey(current)]
    const next = readString('CLOUDBASE_MASTER_KEY_NEXT')
    if (next !== null) {
        keys.push(parseMasterKey(next))
    }
    return Object.freeze(keys)
}

/** 解析微信 API 基址：只接受 https 或本地回环 mock，去掉末尾斜杠 */
function readWechatApiOrigin(): string {
    const raw = readString('WECHAT_API_ORIGIN')
    if (raw === null) {
        return DEFAULT_WECHAT_API_ORIGIN
    }
    if (!raw.startsWith('https://') && !LOCAL_MOCK_ORIGIN.test(raw)) {
        throw new ConfigInvalidError('WECHAT_API_ORIGIN', MSG.config.originHttps)
    }
    return raw.endsWith('/') ? raw.slice(0, -1) : raw
}

/**
 * 获取冻结后的运行时配置。首次调用解析并缓存，后续直接复用；
 * 解析失败抛 ConfigMissingError / ConfigInvalidError / CryptoFormatError。
 */
export function getConfig(): ProxyConfig {
    if (cachedConfig !== null) {
        return cachedConfig
    }
    const isOpsMode = readBoolean('CLOUDBASE_OPS_MODE', false)
    const envId = readString('CLOUDBASE_ENV_ID')
    if (isOpsMode && envId === null) {
        throw new ConfigMissingError('CLOUDBASE_ENV_ID')
    }
    cachedConfig = Object.freeze({
        envId,
        region: readString('CLOUDBASE_REGION'),
        // 服务端 API Key：云函数内平台不注入临时凭据，数据库访问必须依赖它
        apiKey: readString('CLOUDBASE_APIKEY'),
        masterKeys: readMasterKeys(),
        signatureWindowSeconds: readPositiveInt('CLOUDBASE_SIGNATURE_WINDOW', DEFAULT_SIGNATURE_WINDOW_SECONDS),
        timeoutMs: readPositiveInt('CLOUDBASE_TIMEOUT_MS', DEFAULT_TIMEOUT_MS),
        wechatUploadTimeoutMs: readPositiveInt('WECHAT_UPLOAD_TIMEOUT_MS', DEFAULT_UPLOAD_TIMEOUT_MS),
        maxBodyBytes: readPositiveInt('CLOUDBASE_MAX_BODY_BYTES', DEFAULT_MAX_BODY_BYTES),
        wechatMaxMediaBytes: readPositiveInt('WECHAT_MAX_MEDIA_BYTES', DEFAULT_WECHAT_MAX_MEDIA_BYTES),
        wechatTokenEarlyRefreshSeconds: readPositiveInt(
            'WECHAT_TOKEN_EARLY_REFRESH_SECONDS',
            DEFAULT_WECHAT_TOKEN_EARLY_REFRESH_SECONDS,
        ),
        wechatTokenMode: readWechatTokenMode(),
        refreshLockTimeoutMs: readPositiveInt('CLOUDBASE_REFRESH_LOCK_TIMEOUT_MS', DEFAULT_REFRESH_LOCK_TIMEOUT_MS),
        logRetentionDays: readPositiveInt('CLOUDBASE_LOG_RETENTION_DAYS', DEFAULT_LOG_RETENTION_DAYS),
        maxAttempts: readPositiveInt('CLOUDBASE_MAX_ATTEMPTS', DEFAULT_MAX_ATTEMPTS),
        wechatApiOrigin: readWechatApiOrigin(),
        corsOrigins: readCorsOrigins(),
        clientIpField: readString('CLOUDBASE_CLIENT_IP_FIELD'),
        opsSecretId: isOpsMode ? readString('TENCENTCLOUD_SECRETID') : null,
        opsSecretKey: isOpsMode ? readString('TENCENTCLOUD_SECRETKEY') : null,
        opsSessionToken: isOpsMode ? readString('TENCENTCLOUD_SESSIONTOKEN') : null,
        internalSecret: readInternalSecret(),
        ticketTtlMs: readTicketTtlMs(),
    })
    return cachedConfig
}

/**
 * 取当前主密钥。readMasterKeys 保证数组至少一项，此处用显式判空而非默认回退值——
 * 回退值会让「密钥配错」变成「静默用了一个错误的密钥」。
 */
export function getPrimaryMasterKey(): Buffer {
    const [primary] = getConfig().masterKeys
    if (primary === undefined) {
        throw new ConfigMissingError('CLOUDBASE_MASTER_KEY')
    }
    return primary
}

/** 配置是否已就绪：供健康检查报告「配置项是否存在」，不暴露取值 */
export function isConfigReady(): boolean {
    try {
        getConfig()
        return true
    } catch (error) {
        if (error instanceof ConfigMissingError || error instanceof ConfigInvalidError || error instanceof CryptoFormatError) {
            return false
        }
        throw error
    }
}

/** 仅供测试重置缓存，生产路径不需要 */
export function resetConfigCache(): void {
    cachedConfig = null
}
