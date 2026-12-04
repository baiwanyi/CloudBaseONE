/**
 * 微信签名模块：服务器配置验证与安全模式消息签名，独立于 AES 加解密。
 * 复用约定：仅依赖 node:crypto 与 MsgCryptConfig 契约；不读环境变量、不访问网络。
 * 关键约束：参数按字典序排序后拼接 sha1；签名比较走常量时间，长度不同直接判否。
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { MsgCryptConfig } from '../types'

/** 计算 sha1 签名：参数按字典序排序后拼接 */
function sha1Of(parts: readonly string[]): string {
    return createHash('sha1').update([...parts].sort().join(''), 'utf8').digest('hex')
}

/** 服务器配置验证签名：token + timestamp + nonce */
export function computeSignature(token: string, timestamp: string, nonce: string): string {
    return sha1Of([token, timestamp, nonce])
}

/** 安全模式签名：token + timestamp + nonce + Encrypt */
export function computeMsgSignature(token: string, timestamp: string, nonce: string, encrypt: string): string {
    return sha1Of([token, timestamp, nonce, encrypt])
}

/** 常量时间比较签名：长度不同直接判否，长度相同时逐字节比较 */
export function isSameSignature(expected: string, actual: string): boolean {
    const left = Buffer.from(expected.toLowerCase(), 'utf8')
    const right = Buffer.from(actual.toLowerCase(), 'utf8')
    if (left.length !== right.length) return false
    return timingSafeEqual(left, right)
}

/** 校验服务器配置签名 */
export function verifySignature(config: MsgCryptConfig, signature: string, timestamp: string, nonce: string): boolean {
    return isSameSignature(computeSignature(config.token, timestamp, nonce), signature)
}

/** 校验安全模式签名 */
export function verifyMsgSignature(
    config: MsgCryptConfig,
    msgSignature: string,
    timestamp: string,
    nonce: string,
    encrypt: string,
): boolean {
    return isSameSignature(computeMsgSignature(config.token, timestamp, nonce, encrypt), msgSignature)
}
