/**
 * 微信消息加解密：AES-128-CBC 解密与被动回复加密，独立于签名校验。
 * 复用约定：仅依赖 node:crypto、MsgCryptConfig 契约与 signature 的签名计算；不读环境变量、不访问网络。
 * 关键约束：EncodingAESKey 必须为 43 位 base64；解密后校验尾部 appid；密文长度有上限；
 * 填充采用 32 字节块 PKCS#7，且逐字节校验填充值，防止伪造密文触发越界读取。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { computeMsgSignature } from './signature'
import type { EncryptedReply, MsgCryptConfig } from '../types'
import { WechatApiError } from '../errors'

/** EncodingAESKey 的形状：43 位标准 base64 字符 */
const AES_KEY_PATTERN = /^[A-Za-z0-9+/]{43}$/u

/** 密文形状：base64，允许末尾填充等号 */
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/u

/** 密文长度上限：微信消息体远小于此值，防止超大输入放大解密成本 */
const MAX_ENCRYPT_BASE64_LENGTH = 262_144

/** 构造解密类错误：统一错误码，避免把上游细节带出 */
function cryptError(message: string, cause?: unknown): WechatApiError {
    return new WechatApiError({
        code: 'CALLBACK_DECRYPT_FAILED',
        message,
        kind: 'input',
        ...(cause === undefined ? {} : { cause }),
    })
}

/** 解码 EncodingAESKey：补齐等号后应为 32 字节，取前 16 字节作为 key 与 iv */
function decodeAesKey(encodingAesKey: string): Buffer {
    if (!AES_KEY_PATTERN.test(encodingAesKey)) throw cryptError('EncodingAESKey 不合法')
    const key = Buffer.from(`${encodingAesKey}=`, 'base64')
    if (key.length !== 32) throw cryptError('EncodingAESKey 长度不合法')
    return key.subarray(0, 16)
}

/** 去除 PKCS#7 填充：块大小为 32 字节，填充值必须与填充长度一致 */
function removePkcs7(buffer: Buffer): Buffer {
    if (buffer.length === 0) throw cryptError('消息体为空')
    const pad = buffer[buffer.length - 1] ?? 0
    if (pad < 1 || pad > 32 || pad > buffer.length) throw cryptError('消息填充不合法')
    for (let index = buffer.length - pad; index < buffer.length; index += 1) {
        if (buffer[index] !== pad) throw cryptError('消息填充不合法')
    }
    return buffer.subarray(0, buffer.length - pad)
}

/** 解密安全模式消息：返回明文 XML，并校验尾部 appid */
export function decryptMessage(config: MsgCryptConfig, encryptBase64: string): string {
    if (!BASE64_PATTERN.test(encryptBase64)) throw cryptError('密文不是合法 base64')
    if (encryptBase64.length > MAX_ENCRYPT_BASE64_LENGTH) throw cryptError('密文超出长度上限')
    const key = decodeAesKey(config.encodingAesKey)
    const decipher = createDecipheriv('aes-128-cbc', key, key)
    decipher.setAutoPadding(false)
    let decrypted: Buffer
    try {
        decrypted = Buffer.concat([decipher.update(Buffer.from(encryptBase64, 'base64')), decipher.final()])
    } catch (error) {
        throw cryptError('消息解密失败', error)
    }
    const unpadded = removePkcs7(decrypted)
    if (unpadded.length < 20) throw cryptError('消息长度不合法')
    const msgLength = unpadded.readUInt32BE(16)
    if (unpadded.length < 20 + msgLength) throw cryptError('消息长度不合法')
    const xml = unpadded.subarray(20, 20 + msgLength).toString('utf8')
    const appid = unpadded.subarray(20 + msgLength).toString('utf8')
    if (appid !== config.appid) throw cryptError('消息 AppID 不匹配')
    return xml
}

/** 加密被动回复：随机 16 字节 + 长度 + 明文 + appid，按 32 字节块填充 */
export function encryptMessage(
    config: MsgCryptConfig,
    xml: string,
    timestamp: string = String(Math.floor(Date.now() / 1000)),
    nonce: string = randomBytes(8).toString('hex'),
): EncryptedReply {
    const key = decodeAesKey(config.encodingAesKey)
    const message = Buffer.from(xml, 'utf8')
    const length = Buffer.alloc(4)
    length.writeUInt32BE(message.length, 0)
    const raw = Buffer.concat([randomBytes(16), length, message, Buffer.from(config.appid, 'utf8')])
    // 微信按 32 字节块填充：余数为 0 时补满一整块，填充值等于填充长度
    const padSize = 32 - (raw.length % 32)
    const padded = Buffer.concat([raw, Buffer.alloc(padSize, padSize)])
    const cipher = createCipheriv('aes-128-cbc', key, key)
    cipher.setAutoPadding(false)
    const encrypt = Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64')
    return {
        encrypt,
        msgSignature: computeMsgSignature(config.token, timestamp, nonce, encrypt),
        timestamp,
        nonce,
    }
}
