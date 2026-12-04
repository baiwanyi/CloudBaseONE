/**
 * 设备鉴权域密码学能力：主密钥解析、凭据密文、签名规范化串与通用安全原语转发。
 * 复用约定：摘要、HMAC、随机串、请求标识与常量时间比较复用 cloudbase/middleware，
 * 本域只保留带身份语义的密文格式与跨端签名规范化串。
 * 关键约束：密文固定带 `v1:` 版本前缀；解密按当前密钥与下一密钥顺序尝试；
 * 摘要比较必须走 isEqualDigest，禁止用 `===`。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { AUTH_MESSAGES } from './messages'

/** 密文版本前缀 */
const CIPHER_VERSION = 'v1'
/** GCM IV 长度 */
const IV_BYTE_LENGTH = 12
/** AES-256 主密钥字节长度 */
const MASTER_KEY_BYTE_LENGTH = 32

/** 密文格式或密钥长度错误 */
export class CryptoFormatError extends Error {
    public constructor(message: string) {
        super(message)
        this.name = 'CryptoFormatError'
    }
}

/** 解密失败：密文损坏、版本未知或主密钥不匹配 */
export class SecretDecryptError extends Error {
    public constructor(message: string) {
        super(message)
        this.name = 'SecretDecryptError'
    }
}

/** 严格解码规范 base64：Node 的 Buffer.from 会忽略非法字符，必须先验证再复编码比对 */
function decodeStrictBase64(value: string, message: string): Buffer {
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(value) || value.length % 4 !== 0) {
        throw new CryptoFormatError(message)
    }
    const decoded = Buffer.from(value, 'base64')
    if (decoded.toString('base64') !== value) throw new CryptoFormatError(message)
    return decoded
}

/** 解析 32 字节 base64 主密钥，只校验形状不回显内容 */
export function parseMasterKey(base64Value: string): Buffer {
    const key = decodeStrictBase64(base64Value, AUTH_MESSAGES.cipherFormat)
    if (key.length !== MASTER_KEY_BYTE_LENGTH) {
        throw new CryptoFormatError(AUTH_MESSAGES.keyLength(MASTER_KEY_BYTE_LENGTH, key.length))
    }
    return key
}

/** AES-256-GCM 加密，输出 `v1:iv:tag:data` */
export function encryptSecret(plaintext: string, key: Buffer): string {
    const iv = randomBytes(IV_BYTE_LENGTH)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return [CIPHER_VERSION, iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join(':')
}

/** AES-256-GCM 解密，按密钥顺序尝试，全部失败才抛错 */
export function decryptSecret(cipherText: string, keys: readonly Buffer[]): string {
    const parts = cipherText.split(':')
    const version = parts[0]
    const ivPart = parts[1]
    const tagPart = parts[2]
    const dataPart = parts[3]
    if (parts.length !== 4 || version !== CIPHER_VERSION || ivPart === undefined || tagPart === undefined || dataPart === undefined) {
        throw new SecretDecryptError(AUTH_MESSAGES.cipherFormat)
    }
    let iv: Buffer
    let tag: Buffer
    let data: Buffer
    try {
        iv = decodeStrictBase64(ivPart, AUTH_MESSAGES.cipherFormat)
        tag = decodeStrictBase64(tagPart, AUTH_MESSAGES.cipherFormat)
        data = decodeStrictBase64(dataPart, AUTH_MESSAGES.cipherFormat)
    } catch {
        throw new SecretDecryptError(AUTH_MESSAGES.cipherFormat)
    }
    if (iv.length !== IV_BYTE_LENGTH || tag.length !== 16 || data.length === 0) {
        throw new SecretDecryptError(AUTH_MESSAGES.cipherFormat)
    }
    for (const key of keys) {
        try {
            const decipher = createDecipheriv('aes-256-gcm', key, iv)
            decipher.setAuthTag(tag)
            const decrypted = Buffer.concat([decipher.update(data), decipher.final()])
            return decrypted.toString('utf8')
        } catch {
            // 换下一把密钥；全部失败后统一报错，不区分密钥错与密文坏
        }
    }
    throw new SecretDecryptError(AUTH_MESSAGES.cipherUndecryptable)
}

/** 通用安全原语由中间件统一提供，本域只转发实际使用的几个，不重复实现 */
export {
    createToken,
    randomHex,
    sha256Hex,
} from '../../runtime/src/middleware'
