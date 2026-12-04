/**
 * 签名单元测试：规范化串拼接、篡改检测、常量时间比较的长度分支、随机性。
 * 关键约束：只依赖纯函数（crypto），不触数据库与网络；规范化串必须与客户端逐字符一致。
 */
import { describe, expect, it } from 'vitest'
import { hmacSha256Hex, isEqualDigest } from '../../packages/runtime/src/middleware'
import { randomHex, sha256Hex } from '../../packages/device-auth/src/crypto'
import { buildSignatureCanonical, isSignatureValid } from '../../packages/device-auth/src/signature'

const CLIENT_ID = 'dev-a1b2c3'
const SECRET = 'f1e2d3c4b5a69788796a5b4c3d2e1f00112233445566778899aabbccddeeff00'
const RAW_BODY = '{"account":"acct-demo","action":"demo.action","body":{}}'
const TIMESTAMP = '1764374400'
const NONCE = '9f2c8a1b4c5d6e7f8091a2b3c4d5e6f7'

/** 按签名规范的参考实现算签名 */
function sign(clientId: string, timestamp: string, nonce: string, rawBody: string, secret: string): string {
    const bodyDigest = sha256Hex(rawBody)
    return hmacSha256Hex(secret, buildSignatureCanonical(clientId, timestamp, nonce, bodyDigest))
}

describe('签名规范化串', () => {
    it('按 clientId / timestamp / nonce / bodyDigest 顺序以换行拼接', () => {
        const canonical = buildSignatureCanonical(CLIENT_ID, TIMESTAMP, NONCE, 'digest')
        expect(canonical).toBe(`${CLIENT_ID}\n${TIMESTAMP}\n${NONCE}\ndigest`)
        expect(canonical.split('\n')).toHaveLength(4)
    })

    it('与签名规范的参考实现产生相同签名', () => {
        const local = sign(CLIENT_ID, TIMESTAMP, NONCE, RAW_BODY, SECRET)
        const bodyDigest = sha256Hex(RAW_BODY)
        const canonicalFromAppendix = [CLIENT_ID, TIMESTAMP, NONCE, bodyDigest].join('\n')
        const expected = hmacSha256Hex(SECRET, canonicalFromAppendix)
        expect(local).toBe(expected)
        expect(local).toHaveLength(64)
    })

    it('篡改 body 后签名不再匹配', () => {
        const original = sign(CLIENT_ID, TIMESTAMP, NONCE, RAW_BODY, SECRET)
        const tampered = sign(CLIENT_ID, TIMESTAMP, NONCE, `${RAW_BODY} `, SECRET)
        expect(isEqualDigest(original, tampered)).toBe(false)
    })

    it('篡改 timestamp 后签名不再匹配', () => {
        const original = sign(CLIENT_ID, TIMESTAMP, NONCE, RAW_BODY, SECRET)
        const tampered = sign(CLIENT_ID, '1764374401', NONCE, RAW_BODY, SECRET)
        expect(isEqualDigest(original, tampered)).toBe(false)
    })

    it('篡改 nonce 后签名不再匹配', () => {
        const original = sign(CLIENT_ID, TIMESTAMP, NONCE, RAW_BODY, SECRET)
        const tampered = sign(CLIENT_ID, TIMESTAMP, '0'.repeat(32), RAW_BODY, SECRET)
        expect(isEqualDigest(original, tampered)).toBe(false)
    })

    it('篡改 clientId 后签名不再匹配', () => {
        const original = sign(CLIENT_ID, TIMESTAMP, NONCE, RAW_BODY, SECRET)
        const tampered = sign('dev-ffffff', TIMESTAMP, NONCE, RAW_BODY, SECRET)
        expect(isEqualDigest(original, tampered)).toBe(false)
    })

    it('body 摘要基于原始字节而非重新序列化', () => {
        const reordered = '{"action":"demo.action","account":"acct-demo","body":{}}'
        expect(sha256Hex(RAW_BODY)).not.toBe(sha256Hex(reordered))
    })
})

describe('签名大小写', () => {
    /** 构造签名请求入参 */
    function buildInput(signature: string) {
        return {
            clientId: CLIENT_ID,
            timestamp: TIMESTAMP,
            nonce: NONCE,
            signature,
            rawBody: RAW_BODY,
            clientIp: null,
            action: 'demo.action',
            account: null,
        }
    }

    it('大写十六进制签名按小写比较后仍通过', () => {
        const signature = sign(CLIENT_ID, TIMESTAMP, NONCE, RAW_BODY, SECRET)
        expect(isSignatureValid(buildInput(signature.toUpperCase()), [SECRET], sha256Hex(RAW_BODY))).toBe(true)
    })

    it('篡改后的签名不通过', () => {
        const signature = sign(CLIENT_ID, TIMESTAMP, NONCE, `${RAW_BODY} `, SECRET)
        expect(isSignatureValid(buildInput(signature), [SECRET], sha256Hex(RAW_BODY))).toBe(false)
    })
})

describe('常量时间比较', () => {
    it('相同摘要返回 true', () => {
        const digest = sha256Hex('payload')
        expect(isEqualDigest(digest, digest)).toBe(true)
    })

    it('等长但不同返回 false', () => {
        expect(isEqualDigest('a'.repeat(64), 'b'.repeat(64))).toBe(false)
    })

    it('长度不同直接返回 false（不进入常量时间比较）', () => {
        expect(isEqualDigest('a'.repeat(64), 'a'.repeat(63))).toBe(false)
        expect(isEqualDigest('', '')).toBe(false)
    })
})

describe('随机串', () => {
    it('两次生成的 nonce 不同且长度为 32', () => {
        const first = randomHex(16)
        const second = randomHex(16)
        expect(first).toHaveLength(32)
        expect(first).not.toBe(second)
    })
})
