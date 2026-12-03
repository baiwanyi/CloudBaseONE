/**
 * 健康检查的配置收口：本函数唯一读取 process.env 的地方，解析结果按进程缓存。
 * 复用约定：就绪判定走 packages/runtime 的通用 probeEnv，主密钥形状与签名窗口默认值由本文件声明，
 * 使运行时包不感知任何 CLOUDBASE_* 键名；不引用其它云函数模块。
 * 关键约束：解析失败不抛错（探针语义），只把缺项名称交给调用方；绝不回显配置取值。
 */
import { probeEnv } from '../../../packages/runtime/src/shared/env-probe'
import { isStrictPositiveInt } from '../../../packages/runtime/src/shared/number'

/** 签名窗口默认值：与业务侧默认值保持一致 */
const DEFAULT_SIGNATURE_WINDOW_SECONDS = 300

/** 主密钥字节数：32 字节 base64 */
const MASTER_KEY_BYTES = 32

/** 必填/可选键清单与需要形状校验的键名 */
const REQUIRED_KEYS = ['CLOUDBASE_MASTER_KEY'] as const
const OPTIONAL_KEYS = ['CLOUDBASE_MASTER_KEY_NEXT'] as const
const MASTER_KEY_NAMES = ['CLOUDBASE_MASTER_KEY', 'CLOUDBASE_MASTER_KEY_NEXT'] as const

/** 探针结果：ready 为 false 时 missingKeys 指出缺项名称（不含取值） */
export interface PlatformConfigProbe {
    readonly ready: boolean
    readonly signatureWindowSeconds: number
    readonly missingKeys: readonly string[]
}

/** 判断主密钥形状：base64 解码后必须恰为 32 字节 */
function isValidMasterKey(value: string): boolean {
    return Buffer.from(value, 'base64').length === MASTER_KEY_BYTES
}

/** 形状校验：只有主密钥键需要校验，其它键一律视为合法 */
function validateMasterKey(name: string, value: string): boolean {
    const shouldCheck = MASTER_KEY_NAMES.some((key) => key === name)
    return !shouldCheck || isValidMasterKey(value)
}

/** 读取签名窗口：非法取值按默认处理，不计入缺失项 */
function readSignatureWindow(env: Record<string, string | undefined>): number {
    const raw = env['CLOUDBASE_SIGNATURE_WINDOW']?.trim() ?? ''
    return raw !== '' && isStrictPositiveInt(raw) ? Number(raw) : DEFAULT_SIGNATURE_WINDOW_SECONDS
}

let cachedProbe: PlatformConfigProbe | null = null

/** 取平台配置探针结果：首次调用解析并缓存，环境变量变更需重启实例 */
export function getPlatformConfig(): PlatformConfigProbe {
    if (cachedProbe === null) {
        const result = probeEnv(process.env, {
            required: REQUIRED_KEYS,
            optional: OPTIONAL_KEYS,
            validate: validateMasterKey,
        })
        cachedProbe = {
            ready: result.ready,
            signatureWindowSeconds: readSignatureWindow(process.env),
            missingKeys: result.missingKeys,
        }
    }
    return cachedProbe
}

/** 仅供测试重置缓存 */
export function resetPlatformConfigCache(): void {
    cachedProbe = null
}
