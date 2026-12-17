/**
 * 微信回调通用协议：时间戳窗口、明文/安全模式验签解密，并统一导出签名、AES 与 XML 解析原语。
 * 复用约定：加解密与签名比较复用 wechat-mp 协议层，本模块只补充时间窗与组合校验；
 * 供小程序消息推送、内容安全异步结果与虚拟支付回调共用，不绑定具体业务事件字段。
 * 关键约束：时间戳必须是整数秒且落在窗口内（防重放）；签名比较走常量时间；
 * 验签失败与时间戳非法统一抛 WechatApiError，不回显签名、密文与明文原文。
 */
import type { MsgCryptConfig, XmlLimits } from '../../wechat-mp/src'
import {
    computeMsgSignature,
    computeSignature,
    decryptMessage,
    encryptMessage,
    isSameSignature,
    parseXml,
    verifyMsgSignature,
    verifySignature,
    WechatApiError,
} from '../../wechat-mp/src'

export { computeMsgSignature, computeSignature, decryptMessage, encryptMessage, isSameSignature, parseXml, verifyMsgSignature, verifySignature }
export type { MsgCryptConfig, XmlLimits }

/** 明文模式回调验签选项 */
export interface PlainCallbackVerifyOptions {
    readonly config: MsgCryptConfig
    readonly signature: string | undefined
    readonly timestamp: string | undefined
    readonly nonce: string | undefined
    /** 允许的时间偏差（秒），必须显式传入 */
    readonly windowSeconds: number
    /** 当前时间（秒），仅供测试注入；缺省取系统时间 */
    readonly nowSeconds?: number
}

/** 安全模式回调解密选项 */
export interface EncryptedCallbackOptions {
    readonly config: MsgCryptConfig
    readonly msgSignature: string | undefined
    readonly timestamp: string | undefined
    readonly nonce: string | undefined
    readonly encrypt: string
    readonly windowSeconds: number
    readonly nowSeconds?: number
}

/** 构造回调输入类错误：统一错误码与中文文案 */
function callbackError(code: string, message: string): WechatApiError {
    return new WechatApiError({ code, message, kind: 'input' })
}

/** 校验时间戳非负整数秒文本：拒绝空串、小数、符号与超长数字 */
function isUnixSecondsText(value: string): boolean {
    return /^\d{1,12}$/u.test(value)
}

/**
 * 校验回调时间戳：必须是整数秒文本且与当前时间偏差不超过 windowSeconds。
 * @returns 原时间戳文本
 * @throws Error windowSeconds 非正数时抛出
 * @throws WechatApiError 时间戳缺失、格式非法或超出窗口时抛 CALLBACK_TIMESTAMP_INVALID
 */
export function assertCallbackTimestamp(
    timestamp: string | undefined,
    windowSeconds: number,
    nowSeconds?: number,
): string {
    if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) {
        throw new Error('windowSeconds 必须是正数')
    }
    if (timestamp === undefined || !isUnixSecondsText(timestamp)) {
        throw callbackError('CALLBACK_TIMESTAMP_INVALID', '回调时间戳缺失或不合法')
    }
    const now = Math.floor(nowSeconds ?? Date.now() / 1000)
    if (Math.abs(now - Number(timestamp)) > windowSeconds) {
        throw callbackError('CALLBACK_TIMESTAMP_INVALID', '回调时间戳已过期')
    }
    return timestamp
}

/**
 * 校验明文模式回调签名：先校验时间戳窗口，再以 token 计算签名并常量时间比较。
 * @throws WechatApiError 时间戳非法抛 CALLBACK_TIMESTAMP_INVALID，签名缺失或不匹配抛 CALLBACK_SIGNATURE_INVALID
 */
export function verifyPlainCallbackSignature(options: PlainCallbackVerifyOptions): void {
    const timestamp = assertCallbackTimestamp(options.timestamp, options.windowSeconds, options.nowSeconds)
    if (options.signature === undefined || options.signature.length === 0) {
        throw callbackError('CALLBACK_SIGNATURE_INVALID', '回调签名缺失')
    }
    const isMatched = verifySignature(options.config, options.signature, timestamp, options.nonce ?? '')
    if (!isMatched) {
        throw callbackError('CALLBACK_SIGNATURE_INVALID', '回调签名校验失败')
    }
}

/**
 * 安全模式回调解密：校验时间戳窗口 → 校验 msg_signature → AES 解密并校验 appid。
 * @returns 解密后的明文（XML 或 JSON 文本）
 * @throws WechatApiError 时间戳非法、签名不匹配抛对应 CALLBACK_ 错误；解密失败由 decryptMessage 抛 CALLBACK_DECRYPT_FAILED
 */
export function decryptSignedCallback(options: EncryptedCallbackOptions): string {
    const timestamp = assertCallbackTimestamp(options.timestamp, options.windowSeconds, options.nowSeconds)
    if (options.msgSignature === undefined || options.msgSignature.length === 0) {
        throw callbackError('CALLBACK_SIGNATURE_INVALID', '回调签名缺失')
    }
    if (options.encrypt.length === 0) {
        throw callbackError('CALLBACK_BODY_INVALID', '回调密文缺失')
    }
    const isMatched = verifyMsgSignature(
        options.config,
        options.msgSignature,
        timestamp,
        options.nonce ?? '',
        options.encrypt,
    )
    if (!isMatched) {
        throw callbackError('CALLBACK_SIGNATURE_INVALID', '回调签名校验失败')
    }
    return decryptMessage(options.config, options.encrypt)
}
