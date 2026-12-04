/**
 * 健康检查配置探针：本函数唯一读取 process.env 的位置，结果按进程缓存。
 * 复用约定：就绪判定委托 runtime 的 probeEnv，形状校验由本文件声明，
 * 使运行时包不感知任何 CLOUDBASE_* 键名；不引用其它云函数模块。
 * 关键约束：解析失败不抛错（探针语义），只返回缺项名称；绝不回显配置取值；
 * 签名窗口固定取代码默认值，不读取未登记的环境变量。
 */
import { probeEnv } from '../../../packages/runtime/src/shared/env-probe'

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

/** 形状校验：主密钥键须为规范 base64 且解码后恰好 32 字节 */
function isValidKey(name: string, value: string): boolean {
    if (!MASTER_KEY_NAMES.some((key) => key === name)) return true
    const decoded = Buffer.from(value, 'base64')
    return decoded.length === MASTER_KEY_BYTES && decoded.toString('base64') === value
}

let cachedProbe: PlatformConfigProbe | null = null

/** 取平台配置探针结果：首次调用解析并缓存，环境变量变更需重启实例 */
export function getPlatformConfig(): PlatformConfigProbe {
    if (cachedProbe === null) {
        const result = probeEnv(process.env, {
            required: REQUIRED_KEYS,
            optional: OPTIONAL_KEYS,
            validate: isValidKey,
        })
        cachedProbe = {
            ready: result.ready,
            signatureWindowSeconds: DEFAULT_SIGNATURE_WINDOW_SECONDS,
            missingKeys: result.missingKeys,
        }
    }
    return cachedProbe
}
