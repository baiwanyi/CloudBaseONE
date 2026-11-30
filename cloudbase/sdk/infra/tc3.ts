/**
 * 腾讯云 TC3-HMAC-SHA256 签名工具，用于调用 CloudBase 管理类 API。
 * 复用约定：签名逻辑为纯函数，入参与返回均为普通对象，便于单测与跨模块复用。
 * 关键约束：x-tc-action 必须小写并参与规范请求串；密钥仅经参数传入，禁止落日志。
 */
import { createHash, createHmac } from 'crypto'
import type { Tc3AuthOptions, Tc3SignedHeaders } from '../types'

/** 计算 SHA256 十六进制摘要 */
function sha256Hex(data: string): string {
    return createHash('sha256').update(data, 'utf8').digest('hex')
}

/** 计算 HMAC-SHA256，返回原始 Buffer 供链式派生 */
function hmacSha256(key: string | Buffer, data: string): Buffer {
    return createHmac('sha256', key).update(data, 'utf8').digest()
}

/**
 * 生成 TC3 签名请求头。
 * @param options secretId/secretKey、service、region、action、version 与可选 payload
 * @returns 调用管理 API 所需的六个请求头
 */
export function signTc3Request(options: Tc3AuthOptions): Tc3SignedHeaders {
    const { secretId, secretKey, service, region, action, version, payload = {} } = options
    const host = `${service}.tencentcloudapi.com`
    const algorithm = 'TC3-HMAC-SHA256'
    const timestamp = options.timestamp ?? String(Math.floor(Date.now() / 1000))
    const date = new Date(Number(timestamp) * 1000).toISOString().slice(0, 10)
    const contentType = 'application/json; charset=utf-8'
    const xTcAction = action.toLowerCase()
    const signedHeaders = 'content-type;host;x-tc-action'

    const hashedPayload = sha256Hex(JSON.stringify(payload))
    const canonicalRequest = [
        'POST',
        '/',
        '',
        `content-type:${contentType}`,
        `host:${host}`,
        `x-tc-action:${xTcAction}`,
        '',
        signedHeaders,
        hashedPayload,
    ].join('\n')
    const stringToSign = [
        algorithm,
        timestamp,
        `${date}/${service}/tc3_request`,
        sha256Hex(canonicalRequest),
    ].join('\n')

    const secretDate = hmacSha256(`TC3${secretKey}`, date)
    const secretService = hmacSha256(secretDate, service)
    const secretSigning = hmacSha256(secretService, 'tc3_request')
    const signature = hmacSha256(secretSigning, stringToSign).toString('hex')
    const authorization =
        `${algorithm} Credential=${secretId}/${date}/${service}/tc3_request, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`

    return {
        Authorization: authorization,
        'X-TC-Action': action,
        'X-TC-Timestamp': timestamp,
        'X-TC-Version': version,
        'Content-Type': contentType,
        'X-TC-Region': region,
    }
}
