/**
 * 统一云函数配置：只在 lib/config.ts 读取环境变量，缺失的必填项直接抛错，不设兜底值。
 * 复用约定：设备鉴权、配对码签发与云开发信息共用同一配置对象；数据库凭据经 cloudbase/sdk 注入，
 * 管理 API 临时凭据由宿主经请求头传入并覆盖配置，不写入版本库。
 * 关键约束：不打印、不回显任何密钥；环境 ID 与主密钥必须有效，失败一律由入口归一为通用错误。
 */

/** 统一运行时配置 */
export interface CloudbaseFunctionConfig {
    readonly envId: string
    readonly region: string | null
    readonly apiKey: string | null
    readonly masterKeys: readonly Buffer[]
    readonly signatureWindowSeconds: number
    readonly clientIpField: string | null
    readonly secretId: string | null
    readonly secretKey: string | null
    readonly secretToken: string | null
}

/** 新配对设备默认动作：覆盖云开发信息与公众号业务动作 */
const DEFAULT_ACTIONS = [
    'cloudbase.*',
    'menu.*',
    'draft.*',
    'freepublish.*',
    'material.*',
    'datacube.*',
    'comment.*',
    'user.*',
    'tag.*',
    'qrcode.*',
    'showqrcode',
] as const

/** 读取非空环境变量 */
function readString(name: string): string | null {
    const value = process.env[name]
    if (value === undefined || value.trim().length === 0) return null
    return value.trim()
}

/** 读取主密钥双槽：至少一项且必须是 32 字节 base64 */
function readMasterKeys(): readonly Buffer[] {
    const keys = [readString('CLOUDBASE_MASTER_KEY'), readString('CLOUDBASE_MASTER_KEY_NEXT')]
        .filter((value): value is string => value !== null)
        .map((value) => Buffer.from(value, 'base64'))
    if (keys.length === 0) throw new Error('缺少 CLOUDBASE_MASTER_KEY')
    if (keys.some((key) => key.length !== 32)) throw new Error('主密钥须为 32 字节 base64')
    return keys
}

/** 读取配置：不缓存，便于测试注入不同环境变量 */
export function getConfig(): CloudbaseFunctionConfig {
    const envId = readString('CLOUDBASE_ENV_ID')
    if (envId === null) throw new Error('缺少 CLOUDBASE_ENV_ID')
    const windowValue = readString('CLOUDBASE_SIGNATURE_WINDOW')
    const signatureWindowSeconds = windowValue === null ? 300 : Number(windowValue)
    if (!Number.isInteger(signatureWindowSeconds) || signatureWindowSeconds <= 0) {
        throw new Error('CLOUDBASE_SIGNATURE_WINDOW 必须是正整数')
    }
    return {
        envId,
        region: readString('TENCENTCLOUD_REGION'),
        apiKey: readString('CLOUDBASE_APIKEY'),
        masterKeys: readMasterKeys(),
        signatureWindowSeconds,
        clientIpField: readString('CLOUDBASE_CLIENT_IP_FIELD'),
        secretId: readString('CLOUDBASE_SECRET_ID'),
        secretKey: readString('CLOUDBASE_SECRET_KEY'),
        secretToken: readString('CLOUDBASE_SECRET_TOKEN'),
    }
}

/** 新配对设备默认动作 */
export function defaultActions(): readonly string[] {
    return DEFAULT_ACTIONS
}

/** 管理 API 是否具备调用条件 */
export function canQueryManagementApi(config: CloudbaseFunctionConfig): boolean {
    return config.secretId !== null && config.secretKey !== null
}
