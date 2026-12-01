/**
 * CloudBase 管理 API 调用：使用 TC3-HMAC-SHA256 签名访问 tcb.tencentcloudapi.com。
 * 复用约定：Action 与 Version 均为代码常量，EnvId 来自服务端配置；请求体不接收用户输入。
 * 关键约束：凭证只从配置注入，不写日志、不回显原始响应错误；HTTP 非 2xx 与 Response.Error 统一抛错。
 */
import { createHash, createHmac } from 'node:crypto'
import type { CloudbaseFunctionConfig } from './config'

/** TCB 管理面服务与版本 */
const TCB_SERVICE = 'tcb'
const TCB_VERSION = '2018-06-08'
const TCB_ENDPOINT = 'https://tcb.tencentcloudapi.com'
const TCB_HOST = 'tcb.tencentcloudapi.com'

/** 判断是否为对象 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 计算 sha256 十六进制摘要 */
function sha256Hex(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** HMAC-SHA256 */
function hmacSha256(key: string | Buffer, value: string): Buffer {
    return createHmac('sha256', key).update(value, 'utf8').digest()
}

/** 构造 TC3 签名头 */
function signRequest(config: CloudbaseFunctionConfig, action: string, payload: string): Record<string, string> {
    const secretId = config.secretId
    const secretKey = config.secretKey
    const region = config.region
    if (secretId === null || secretKey === null) {
        throw new Error('缺少 CLOUDBASE_SECRET_ID / CLOUDBASE_SECRET_KEY')
    }
    const timestamp = Math.floor(Date.now() / 1000).toString()
    const date = new Date(Number(timestamp) * 1000).toISOString().slice(0, 10)
    const contentType = 'application/json; charset=utf-8'
    const signedHeaders = 'content-type;host;x-tc-action'
    const canonicalRequest = [
        'POST',
        '/',
        '',
        `content-type:${contentType}`,
        `host:${TCB_HOST}`,
        `x-tc-action:${action.toLowerCase()}`,
        '',
        signedHeaders,
        sha256Hex(payload),
    ].join('\n')
    const credentialScope = `${date}/${TCB_SERVICE}/tc3_request`
    const stringToSign = ['TC3-HMAC-SHA256', timestamp, credentialScope, sha256Hex(canonicalRequest)].join('\n')
    const secretDate = hmacSha256(`TC3${secretKey}`, date)
    const secretService = hmacSha256(secretDate, TCB_SERVICE)
    const secretSigning = hmacSha256(secretService, 'tc3_request')
    const signature = hmacSha256(secretSigning, stringToSign).toString('hex')
    return {
        Authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
        'Content-Type': contentType,
        'X-TC-Action': action,
        'X-TC-Timestamp': timestamp,
        'X-TC-Version': TCB_VERSION,
        ...(config.secretToken === null ? {} : { 'X-TC-Token': config.secretToken }),
        ...(region === null ? {} : { 'X-TC-Region': region }),
    }
}

/** 调用 TCB 管理 API 并解包 Response */
export async function callTcbApi<T extends Record<string, unknown>>(config: CloudbaseFunctionConfig, action: string, params: Record<string, unknown> = {}): Promise<T> {
    const payload = JSON.stringify({ EnvId: config.envId, ...params })
    const response = await fetch(TCB_ENDPOINT, {
        method: 'POST',
        headers: signRequest(config, action, payload),
        body: payload,
        signal: AbortSignal.timeout(20_000),
    })
    if (!response.ok) {
        throw new Error(`TCB ${action} HTTP ${response.status}`)
    }
    const json: unknown = await response.json()
    if (!isRecord(json) || !isRecord(json['Response'])) {
        throw new Error(`TCB ${action} 响应缺少 Response`)
    }
    const wrapped = json['Response']
    const error = wrapped['Error']
    if (isRecord(error) && typeof error['Code'] === 'string') {
        throw new Error(`TCB ${action} 错误 ${error['Code']}`)
    }
    return wrapped as T
}
