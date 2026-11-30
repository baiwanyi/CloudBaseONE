/**
 * 业务密码学层：AES-256-GCM 密文格式、主密钥解析与签名规范化串。
 * 复用约定：摘要、HMAC、随机串、请求标识、常量时间比较与规范化 JSON 一律复用
 * `cloudbase/middleware` 的安全原语，本模块只保留带业务语义的部分（密文版本前缀、
 * 主密钥双槽解密、跨端签名规范化串），并重导出原语以保持既有引用路径不变。
 * 关键约束：密文一律带 `v1:` 版本前缀，解密按「当前密钥 → 下一个密钥」顺序尝试，
 * 为双密钥轮换留出兼容分支；比较摘要必须走 isEqualDigest，禁止用 `===`。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { CIPHER_VERSION, IV_BYTE_LENGTH, MASTER_KEY_BYTE_LENGTH } from './constants'
import { MSG } from './messageTexts'

/** 解密失败：密文损坏、版本不认识，或主密钥不匹配 */
export class SecretDecryptError extends Error {
    public constructor(message: string) {
        super(message)
        this.name = 'SecretDecryptError'
    }
}

/** 摘要或密钥长度不合法 */
export class CryptoFormatError extends Error {
    public constructor(message: string) {
        super(message)
        this.name = 'CryptoFormatError'
    }
}

/**
 * 拼接签名规范化串：`clientId\ntimestamp\nnonce\nsha256Hex(rawBody)`。
 * 该串是跨端契约，客户端 proxySigner 必须逐字符一致；
 * rawBody 传**原始字节的摘要**，不能把解析后的对象重新序列化再摘要。
 */
export function buildSignatureCanonical(
    clientId: string,
    timestamp: string,
    nonce: string,
    bodyDigest: string,
): string {
    return [clientId, timestamp, nonce, bodyDigest].join('\n')
}

/**
 * 解析主密钥：必须是 32 字节的 base64，长度不符即拒绝启动。
 * 只校验形状，不记录、不回显任何密钥内容。
 */
export function parseMasterKey(base64Value: string): Buffer {
    const key = Buffer.from(base64Value, 'base64')
    if (key.length !== MASTER_KEY_BYTE_LENGTH) {
        throw new CryptoFormatError(MSG.crypto.keyLength(MASTER_KEY_BYTE_LENGTH, key.length))
    }
    return key
}

/** AES-256-GCM 加密，输出 `v1:iv:tag:data`（各段 base64） */
export function encryptSecret(plaintext: string, key: Buffer): string {
    const iv = randomBytes(IV_BYTE_LENGTH)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return [CIPHER_VERSION, iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join(':')
}

/**
 * AES-256-GCM 解密。keys 按「当前密钥、下一个密钥」顺序尝试，
 * 全部失败才抛 SecretDecryptError——这样轮换期间新旧密文都能读。
 */
export function decryptSecret(cipherText: string, keys: readonly Buffer[]): string {
    const parts = cipherText.split(':')
    const version = parts[0]
    const ivPart = parts[1]
    const tagPart = parts[2]
    const dataPart = parts[3]
    if (parts.length !== 4 || version !== CIPHER_VERSION || ivPart === undefined || tagPart === undefined || dataPart === undefined) {
        throw new SecretDecryptError(MSG.crypto.cipherFormat)
    }
    const iv = Buffer.from(ivPart, 'base64')
    const tag = Buffer.from(tagPart, 'base64')
    const data = Buffer.from(dataPart, 'base64')
    for (const key of keys) {
        try {
            const decipher = createDecipheriv('aes-256-gcm', key, iv)
            decipher.setAuthTag(tag)
            const decrypted = Buffer.concat([decipher.update(data), decipher.final()])
            return decrypted.toString('utf8')
        } catch {
            // 换下一把密钥；全部失败后统一报错，不区分「密钥错」与「密文坏」
        }
    }
    throw new SecretDecryptError(MSG.crypto.cipherUndecryptable)
}

/** 通用安全原语由中间件统一提供，此处重导出以保持既有引用路径与测试入口不变 */
export {
    canonicalJson,
    createRequestId,
    createToken,
    digestPrefix,
    hmacSha256Hex,
    isEqualDigest,
    randomHex,
    sha256Hex,
} from '../../../middleware'
