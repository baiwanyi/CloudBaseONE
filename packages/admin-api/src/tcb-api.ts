/**
 * CloudBase 管理 API 客户端：使用 TC3-HMAC-SHA256 签名访问 tcb.tencentcloudapi.com。
 * 复用约定：Action 与 Version 均为代码常量，EnvId 与凭据由调用方经配置注入；
 * 请求体只接受调用方传入的固定字段，不读环境变量、不访问数据库。
 * 关键约束：凭证只从配置读取，不写日志、不回显原始响应错误；HTTP 非 2xx 与 Response.Error 统一抛错；
 * 请求超时必设，避免网络挂起占满云函数实例。
 */
import { createHash, createHmac } from 'node:crypto'

/** TCB 管理面服务与版本 */
const TCB_SERVICE = 'tcb'
const TCB_VERSION = '2018-06-08'
const TCB_ENDPOINT = 'https://tcb.tencentcloudapi.com'
const TCB_HOST = 'tcb.tencentcloudapi.com'
/** 管理 API 请求超时：20 秒内未返回按网络失败处理 */
const TCB_TIMEOUT_MS = 20_000

/** 管理 API 配置：凭据缺失时调用直接抛错，由调用方决定是否降级 */
export interface TcbApiConfig {
    readonly envId: string
    readonly region: string | null
    readonly secretId: string | null
    readonly secretKey: string | null
    readonly secretToken: string | null
}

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
function signRequest(config: TcbApiConfig, action: string, payload: string): Record<string, string> {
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

/**
 * 调用 TCB 管理 API 并解包 Response。
 * @param config 环境与临时凭据配置
 * @param action TCB 管理面动作名，必须是代码常量
 * @param params 动作参数，由调用方构造固定字段
 * @returns 已移除 Response 外壳的动作结果
 */
export async function callTcbApi<T extends Record<string, unknown>>(
    config: TcbApiConfig,
    action: string,
    params: Record<string, unknown> = {},
): Promise<T> {
    const payload = JSON.stringify({ EnvId: config.envId, ...params })
    const response = await fetch(TCB_ENDPOINT, {
        method: 'POST',
        headers: signRequest(config, action, payload),
        body: payload,
        signal: AbortSignal.timeout(TCB_TIMEOUT_MS),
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
