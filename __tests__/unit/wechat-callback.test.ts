/**
 * 微信回调通用协议单元测试：时间戳窗口、明文验签、安全模式验签解密与原语重导出。
 * 复用约定：密文由 encryptMessage 现场生成，签名由 computeSignature/computeMsgSignature 计算，
 * 时间通过 nowSeconds 注入，不访问真实微信服务。
 * 关键约束：时间戳必须是整数秒且在窗口内；签名不匹配必须抛 CALLBACK_SIGNATURE_INVALID；
 * 解密后 appid 不匹配必须抛 CALLBACK_DECRYPT_FAILED；失败不得回显签名或密文原文。
 */
import { describe, expect, it } from 'vitest'
import {
    assertCallbackTimestamp,
    computeSignature,
    decryptSignedCallback,
    encryptMessage,
    parseXml,
    verifyPlainCallbackSignature,
    WechatApiError,
    type MsgCryptConfig,
} from '../../packages/wechat-mini/src'

/** 回调测试配置：EncodingAESKey 为 43 位合法 base64 字符 */
const CONFIG: MsgCryptConfig = {
    token: 'callback-token',
    encodingAesKey: 'A'.repeat(43),
    appid: 'wx-app-test',
}

/** 固定测试时间（秒） */
const NOW = 1_800_000_000

/** 断言调用抛出指定错误码的 WechatApiError */
function expectWechatError(handler: () => unknown, code: string): void {
    try {
        handler()
    } catch (error) {
        if (WechatApiError.is(error)) {
            expect(error.code).toBe(code)
            return
        }
        throw error
    }
    throw new Error(`预期抛出 WechatApiError(${code})，实际未抛出`)
}

describe('回调时间戳窗口', () => {
    it('窗口内整数秒通过并返回原值', () => {
        expect(assertCallbackTimestamp(String(NOW), 300, NOW)).toBe(String(NOW))
        expect(assertCallbackTimestamp(String(NOW - 300), 300, NOW)).toBe(String(NOW - 300))
        expect(assertCallbackTimestamp(String(NOW + 300), 300, NOW)).toBe(String(NOW + 300))
    })

    it('缺失、非整数秒与超出窗口一律拒绝', () => {
        expectWechatError(() => assertCallbackTimestamp(undefined, 300, NOW), 'CALLBACK_TIMESTAMP_INVALID')
        expectWechatError(() => assertCallbackTimestamp('1.5', 300, NOW), 'CALLBACK_TIMESTAMP_INVALID')
        expectWechatError(() => assertCallbackTimestamp('-1', 300, NOW), 'CALLBACK_TIMESTAMP_INVALID')
        expectWechatError(() => assertCallbackTimestamp('abc', 300, NOW), 'CALLBACK_TIMESTAMP_INVALID')
        expectWechatError(() => assertCallbackTimestamp(String(NOW - 301), 300, NOW), 'CALLBACK_TIMESTAMP_INVALID')
        expectWechatError(() => assertCallbackTimestamp(String(NOW + 301), 300, NOW), 'CALLBACK_TIMESTAMP_INVALID')
    })

    it('窗口参数必须为正数', () => {
        expect(() => assertCallbackTimestamp(String(NOW), 0, NOW)).toThrow('windowSeconds 必须是正数')
        expect(() => assertCallbackTimestamp(String(NOW), Number.NaN, NOW)).toThrow('windowSeconds 必须是正数')
    })
})

describe('明文模式验签', () => {
    it('正确签名通过', () => {
        const timestamp = String(NOW - 10)
        const nonce = 'nonce-1'
        const signature = computeSignature(CONFIG.token, timestamp, nonce)

        expect(() => verifyPlainCallbackSignature({
            config: CONFIG,
            signature,
            timestamp,
            nonce,
            windowSeconds: 300,
            nowSeconds: NOW,
        })).not.toThrow()
    })

    it('签名缺失或不匹配抛 CALLBACK_SIGNATURE_INVALID', () => {
        const timestamp = String(NOW - 10)
        expectWechatError(() => verifyPlainCallbackSignature({
            config: CONFIG,
            signature: undefined,
            timestamp,
            nonce: 'n',
            windowSeconds: 300,
            nowSeconds: NOW,
        }), 'CALLBACK_SIGNATURE_INVALID')
        expectWechatError(() => verifyPlainCallbackSignature({
            config: CONFIG,
            signature: 'deadbeef',
            timestamp,
            nonce: 'n',
            windowSeconds: 300,
            nowSeconds: NOW,
        }), 'CALLBACK_SIGNATURE_INVALID')
    })

    it('时间戳过期先于签名校验失败', () => {
        expectWechatError(() => verifyPlainCallbackSignature({
            config: CONFIG,
            signature: 'deadbeef',
            timestamp: String(NOW - 1000),
            nonce: 'n',
            windowSeconds: 300,
            nowSeconds: NOW,
        }), 'CALLBACK_TIMESTAMP_INVALID')
    })
})

describe('安全模式验签解密', () => {
    const xml = '<xml><Event>wxa_media_check</Event><isrisky>0</isrisky></xml>'
    const nonce = 'nonce-2'
    const timestamp = String(NOW)

    it('正确签名与密文解密返回原文', () => {
        const encrypted = encryptMessage(CONFIG, xml, timestamp, nonce)

        const plain = decryptSignedCallback({
            config: CONFIG,
            msgSignature: encrypted.msgSignature,
            timestamp,
            nonce,
            encrypt: encrypted.encrypt,
            windowSeconds: 300,
            nowSeconds: NOW,
        })

        expect(plain).toBe(xml)
    })

    it('签名不匹配、篡改密文与过期时间戳均拒绝', () => {
        const encrypted = encryptMessage(CONFIG, xml, timestamp, nonce)
        expectWechatError(() => decryptSignedCallback({
            config: CONFIG,
            msgSignature: '0'.repeat(40),
            timestamp,
            nonce,
            encrypt: encrypted.encrypt,
            windowSeconds: 300,
            nowSeconds: NOW,
        }), 'CALLBACK_SIGNATURE_INVALID')

        const tampered = `${encrypted.encrypt.slice(0, -2)}${encrypted.encrypt.endsWith('AA') ? 'BB' : 'AA'}`
        expectWechatError(() => decryptSignedCallback({
            config: CONFIG,
            msgSignature: encrypted.msgSignature,
            timestamp,
            nonce,
            encrypt: tampered,
            windowSeconds: 300,
            nowSeconds: NOW,
        }), 'CALLBACK_SIGNATURE_INVALID')

        expectWechatError(() => decryptSignedCallback({
            config: CONFIG,
            msgSignature: encrypted.msgSignature,
            timestamp,
            nonce,
            encrypt: encrypted.encrypt,
            windowSeconds: 300,
            nowSeconds: NOW + 1000,
        }), 'CALLBACK_TIMESTAMP_INVALID')
    })

    it('缺少签名或密文被拒绝', () => {
        expectWechatError(() => decryptSignedCallback({
            config: CONFIG,
            msgSignature: undefined,
            timestamp,
            nonce,
            encrypt: 'anything',
            windowSeconds: 300,
            nowSeconds: NOW,
        }), 'CALLBACK_SIGNATURE_INVALID')
        expectWechatError(() => decryptSignedCallback({
            config: CONFIG,
            msgSignature: 'sig',
            timestamp,
            nonce,
            encrypt: '',
            windowSeconds: 300,
            nowSeconds: NOW,
        }), 'CALLBACK_BODY_INVALID')
    })

    it('解密后 appid 不匹配抛 CALLBACK_DECRYPT_FAILED', () => {
        const encrypted = encryptMessage(CONFIG, xml, timestamp, nonce)

        expectWechatError(() => decryptSignedCallback({
            config: { ...CONFIG, appid: 'wx-other-app' },
            msgSignature: encrypted.msgSignature,
            timestamp,
            nonce,
            encrypt: encrypted.encrypt,
            windowSeconds: 300,
            nowSeconds: NOW,
        }), 'CALLBACK_DECRYPT_FAILED')
    })
})

describe('协议原语重导出', () => {
    it('parseXml 可直接解析回调 XML 并拒绝危险声明', () => {
        expect(parseXml('<xml><Event>wxa_media_check</Event></xml>')).toEqual({ Event: 'wxa_media_check' })
        expect(() => parseXml('<!DOCTYPE x [<!ENTITY a "b">]><xml><A>1</A></xml>')).toThrow()
    })
})
