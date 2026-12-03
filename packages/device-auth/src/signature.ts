/**
 * 签名材料准备与校验：头部形状、时间窗、双槽凭据解密、规范化串与 HMAC 匹配。
 * 复用约定：规范化串与客户端 proxySigner 逐字符一致，摘要比较走 middleware 的常量时间实现；
 * 双槽解密的容错规则（当前槽错误上抛、下一槽失败忽略）在此收口。
 * 关键约束：形状与时间窗失败用粗粒度文案，不区分密钥错与签名错；无可用凭据一律按内部故障处理。
 */
import { CLIENT_ID_PATTERN, NONCE_LENGTH, SIGNATURE_LENGTH, TIMESTAMP_PATTERN } from './constants'
import { CryptoFormatError, SecretDecryptError, decryptSecret } from './crypto'
import { DeviceAuthError, authInvalid, badRequest, internalError } from './errors'
import { AUTH_MESSAGES, SIGNATURE_MESSAGES } from './messages'
import type { ClientRecord, SignatureRequestInput } from './types'
import { hmacSha256Hex, isEqualDigest } from '../../runtime/src/middleware'

/** 固定长度的十六进制串 */
function isHexOfLength(value: string, length: number): boolean {
    return value.length === length && /^[0-9a-fA-F]+$/.test(value)
}

/** 断言签名头形状与时间戳窗口 */
export function assertSignatureShape(input: SignatureRequestInput, windowSeconds: number): void {
    const { clientId, timestamp, nonce, signature } = input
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

/** 读取双槽凭据：当前槽解密失败且属域错误时上抛，下一槽失败忽略 */
export function readClientSecrets(client: ClientRecord, masterKeys: readonly Buffer[]): readonly string[] {
    const secrets: string[] = []
    try {
        secrets.push(decryptSecret(client.secretCipher, masterKeys))
    } catch (error) {
        // 当前槽解密失败属配置错误，转为域错误上抛；CryptoFormatError/SecretDecryptError 并非 DeviceAuthError 子类
        if (error instanceof CryptoFormatError || error instanceof SecretDecryptError) {
            throw internalError(AUTH_MESSAGES.credentialUndecryptable)
        }
    }
    if (client.secretCipherNext !== null) {
        try {
            secrets.push(decryptSecret(client.secretCipherNext, masterKeys))
        } catch {
            // 下一槽解密失败不影响当前槽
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
    for (const secret of secrets) {
        if (isEqualDigest(hmacSha256Hex(secret, canonical), received)) return true
    }
    return false
}
