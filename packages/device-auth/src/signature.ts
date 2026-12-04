/**
 * 签名材料准备与校验：头部形状、时间窗、双槽凭据解密、规范化串与 HMAC 匹配。
 * 复用约定：规范化串与客户端 proxySigner 逐字符一致，摘要比较走 middleware 的常量时间实现；
 * 双槽解密逐槽尝试：当前槽解密失败仍继续尝试下一槽，使主密钥轮换窗口期仍可完成认证。
 * 关键约束：形状与时间窗失败用粗粒度文案，不区分密钥错与签名错；两槽都不可用才按内部故障处理。
 */
import { CLIENT_ID_PATTERN, NONCE_LENGTH, SIGNATURE_LENGTH, TIMESTAMP_PATTERN } from './constants'
import { decryptSecret } from './crypto'
import { DeviceAuthError, authInvalid, badRequest } from './errors'
import { AUTH_MESSAGES, SIGNATURE_MESSAGES } from './messages'
import type { ClientRecord, SignatureRequestInput } from './types'
import { hmacSha256Hex, isEqualDigest } from '../../runtime/src/middleware'

/** 固定长度的十六进制串 */
function isHexOfLength(value: string, length: number): boolean {
    return value.length === length && /^[0-9a-fA-F]+$/.test(value)
}

/** 断言签名头形状与时间戳窗口 */
export function assertSignatureShape(input: SignatureRequestInput, windowSeconds: number): void {
    const { clientId, timestamp, nonce, signature, rawBody } = input
    if (typeof rawBody !== 'string') throw badRequest(SIGNATURE_MESSAGES.badHeader)
    const isShaped = CLIENT_ID_PATTERN.test(clientId)
        && TIMESTAMP_PATTERN.test(timestamp)
        && isHexOfLength(nonce, NONCE_LENGTH)
        && isHexOfLength(signature, SIGNATURE_LENGTH)
    if (!isShaped) throw badRequest(SIGNATURE_MESSAGES.badHeader)
    const timestampSeconds = Number.parseInt(timestamp, 10)
    if (Math.abs(Math.floor(Date.now() / 1000) - timestampSeconds) > windowSeconds) {
        throw authInvalid(SIGNATURE_MESSAGES.timestampOutOfWindow)
    }
}

/** 读取双槽凭据：逐槽尝试，任一槽可用即可认证，两槽都不可用才报错 */
export function readClientSecrets(client: ClientRecord, masterKeys: readonly Buffer[]): readonly string[] {
    const secrets: string[] = []
    // 当前槽失败不阻断下一槽：主密钥轮换过程中，旧密钥可能已被移除但新槽已就绪
    try {
        secrets.push(decryptSecret(client.secretCipher, masterKeys))
    } catch {
        // 当前槽不可用，继续尝试下一槽
    }
    if (client.secretCipherNext !== null) {
        try {
            secrets.push(decryptSecret(client.secretCipherNext, masterKeys))
        } catch {
            // 下一槽不可用，不影响已解出的凭据
        }
    }
    if (secrets.length === 0) {
        throw new DeviceAuthError({ code: 'CREDENTIAL_INVALID', message: AUTH_MESSAGES.credentialUndecryptable, kind: 'internal' })
    }
    return secrets
}

/** 拼接签名规范化串：clientId、timestamp、nonce、rawBody 摘要逐行连接 */
export function buildSignatureCanonical(clientId: string, timestamp: string, nonce: string, bodyDigest: string): string {
    return [clientId, timestamp, nonce, bodyDigest].join('\n')
}

/** 用任一凭据校验签名，命中即返回 true；收到的大写十六进制统一小写后比较 */
export function isSignatureValid(input: SignatureRequestInput, secrets: readonly string[], bodyDigest: string): boolean {
    const canonical = buildSignatureCanonical(input.clientId, input.timestamp, input.nonce, bodyDigest)
    const received = input.signature.toLowerCase()
    let isMatched = false
    for (const secret of secrets) {
        // 对所有槽都完成一次常量时间比较，避免命中顺序形成可测的耗时差异
        if (isEqualDigest(hmacSha256Hex(secret, canonical), received)) isMatched = true
    }
    return isMatched
}
