/**
 * 敏感字段加解密：AppSecret、EncodingAESKey 与接口调用凭据统一以 AES-256-GCM 落库。
 * 复用约定：主密钥与轮换密钥由 lib/config 注入，本模块不读环境变量；输出格式自带版本号。
 * 关键约束：解密按「当前 → 下一」逐槽尝试，全部失败才报错；密文格式非法直接判错；
 * 任何分支都不得把明文写入日志或错误消息。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { getConfig } from './config'

/** 密文版本：字段格式变更时升级，便于识别历史数据 */
const CIPHER_VERSION = 'v1'

/** GCM 随机 IV 长度 */
const IV_BYTES = 12

/** GCM 认证标签长度 */
const TAG_BYTES = 16

/** 掩码阈值：不超过该长度的明文整体遮蔽 */
const MASK_THRESHOLD = 8

/** 敏感字段加解密能力 */
export interface SecretBox {
    /** 加密为 `v1.iv.data.tag`，各段 base64url */
    readonly seal: (plain: string) => string
    /** 解密；当前密钥失败时依次尝试轮换密钥 */
    readonly open: (cipher: string) => string
    /** 掩码：保留首尾各 4 位，短值整体遮蔽 */
    readonly mask: (plain: string) => string
}

/** 使用指定密钥解密单段密文 */
function decryptWith(key: Buffer, parts: readonly string[]): string {
    const [ivPart, dataPart, tagPart] = parts
    if (ivPart === undefined || dataPart === undefined || tagPart === undefined) {
        throw new Error('密文格式不合法')
    }
    const iv = Buffer.from(ivPart, 'base64url')
    const data = Buffer.from(dataPart, 'base64url')
    const tag = Buffer.from(tagPart, 'base64url')
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error('密文格式不合法')
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
}

/** 创建加解密实例：至少一个 32 字节密钥，首个用于加密 */
export function createSecretBox(keys: readonly Buffer[]): SecretBox {
    const primary = keys[0]
    if (primary === undefined) throw new Error('缺少主密钥')
    for (const key of keys) {
        if (key.length !== 32) throw new Error('主密钥必须是 32 字节')
    }
    // 显式定类型：闭包内对数组元素的收窄不可靠，避免每次加密都重复判空
    const primaryKey: Buffer = primary

    function seal(plain: string): string {
        const iv = randomBytes(IV_BYTES)
        const cipher = createCipheriv('aes-256-gcm', primaryKey, iv)
        const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
        const tag = cipher.getAuthTag()
        return [CIPHER_VERSION, iv.toString('base64url'), data.toString('base64url'), tag.toString('base64url')].join('.')
    }

    function open(cipherText: string): string {
        const parts = cipherText.split('.')
        if (parts.length !== 4 || parts[0] !== CIPHER_VERSION) throw new Error('密文格式不合法')
        const [, ...rest] = parts
        for (const key of keys) {
            try {
                return decryptWith(key, rest)
            } catch {
                // 轮换期允许前一槽解不开：继续尝试下一槽，全部失败才对外报错
            }
        }
        throw new Error('敏感字段解密失败')
    }

    function mask(plain: string): string {
        if (plain.length <= MASK_THRESHOLD) return '****'
        return `${plain.slice(0, 4)}****${plain.slice(-4)}`
    }

    return { seal, open, mask }
}

/** 进程内共享实例：主密钥解析只做一次 */
let sharedBox: SecretBox | null = null

/** 取得共享加解密实例 */
export function getSecretBox(): SecretBox {
    if (sharedBox === null) {
        sharedBox = createSecretBox(getConfig().masterKeys)
    }
    return sharedBox
}

/** 仅供测试重置共享实例 */
export function resetSecretBoxForTest(): void {
    sharedBox = null
}
