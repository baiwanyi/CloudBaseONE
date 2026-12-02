/**
 * 平台配置探针：只判定与云函数运行强相关的通用配置，不涉及任何业务参数。
 * 复用约定：接收 env 快照的纯函数，不读取 process.env——读取与缓存由各函数的
 * `lib/config.ts` 负责，从而不破坏「环境变量只在一处读」的约束。
 * 关键约束：只返回就绪标志、窗口秒数与缺失项名称，绝不回显任何配置取值；
 * 判定口径仅覆盖平台必需项，不等同于业务函数的完整参数校验。
 */
import { isStrictPositiveInt } from './number'

/** 探针结果：ready 为 false 时 missingKeys 指出缺项名称（不含取值） */
export interface PlatformConfigProbe {
    readonly ready: boolean
    readonly signatureWindowSeconds: number
    readonly missingKeys: readonly string[]
}

/** 默认签名窗口：与业务侧默认值保持一致 */
const DEFAULT_SIGNATURE_WINDOW_SECONDS = 300

/** 主密钥字节数：32 字节 base64 */
const MASTER_KEY_BYTES = 32

/** 取非空字符串配置：空白视同未设置 */
function readNonEmpty(env: Record<string, string | undefined>, name: string): string | null {
    const raw = env[name]
    if (raw === undefined) {
        return null
    }
    const trimmed = raw.trim()
    return trimmed === '' ? null : trimmed
}

/** 判断主密钥形状：base64 解码后必须恰为 32 字节 */
function isValidMasterKey(value: string): boolean {
    return Buffer.from(value, 'base64').length === MASTER_KEY_BYTES
}

/** 读取正整数配置：仅接受纯数字串，非法时回退默认值，不抛错（探针只做判定，不阻断） */
function readPositiveInt(env: Record<string, string | undefined>, name: string, fallback: number): number {
    const raw = readNonEmpty(env, name)
    if (raw === null) {
        return fallback
    }
    if (!isStrictPositiveInt(raw)) {
        return fallback
    }
    return Number(raw)
}

/**
 * 解析平台配置：主密钥必填且形状合法，轮换密钥可选但一旦填写同样校验，
 * 签名窗口可选（非法取值按默认处理，不计入缺失项）。
 */
export function probePlatformConfig(env: Record<string, string | undefined>): PlatformConfigProbe {
    const missingKeys: string[] = []

    const masterKey = readNonEmpty(env, 'CLOUDBASE_MASTER_KEY')
    if (masterKey === null || !isValidMasterKey(masterKey)) {
        missingKeys.push('CLOUDBASE_MASTER_KEY')
    }

    const nextMasterKey = readNonEmpty(env, 'CLOUDBASE_MASTER_KEY_NEXT')
    if (nextMasterKey !== null && !isValidMasterKey(nextMasterKey)) {
        missingKeys.push('CLOUDBASE_MASTER_KEY_NEXT')
    }

    return {
        ready: missingKeys.length === 0,
        signatureWindowSeconds: readPositiveInt(env, 'CLOUDBASE_SIGNATURE_WINDOW', DEFAULT_SIGNATURE_WINDOW_SECONDS),
        missingKeys,
    }
}
