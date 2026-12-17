/**
 * 小程序服务端接口客户端：按能力表发起请求，固定官方域名并归一错误。
 * 复用约定：错误分类取自 wechat-mp 的 WechatApiError 与 fromErrcode，请求构造与响应解析在本文件收口；
 * 传输契约集中在 types，调用方只传能力名与参数，不拼 URL。
 * 关键约束：域名写死为官方 api.weixin.qq.com，调用方无法注入其他主机；路径只来自能力白名单；
 * 超时必设且构造期校验；上游 errmsg 不回显，二进制响应只在声明 raw 的能力上启用。
 */
import { getMiniCapability, type MiniCapabilitySpec, type MiniCapabilityName } from './capabilities'
import { fromErrcode, WechatApiError } from '../../wechat-mp/src/errors'

/** 小程序服务端 API 唯一允许的域名 */
export const MINI_API_BASE_URL = 'https://api.weixin.qq.com'

/** 默认请求超时：10 秒内未返回按网络失败处理 */
const DEFAULT_TIMEOUT_MS = 10_000

/** 最小 fetch 契约：便于测试注入而不必伪造完整全局类型 */
export type MiniWechatFetch = (input: string, init?: RequestInit) => Promise<Response>

/** 单次调用入参：参数按能力声明的 body 形态放入 JSON 或查询串 */
export interface MiniWechatCallOptions {
    readonly capability: MiniCapabilityName
    readonly accessToken?: string | null
    readonly params?: Readonly<Record<string, unknown>>
}

/** 调用结果：JSON 与二进制二选一 */
export interface MiniWechatCallResult {
    readonly payload: Record<string, unknown> | null
    readonly raw: Uint8Array | null
    readonly contentType: string | null
}

/** 客户端：一个实例复用同一超时配置，可安全跨请求复用 */
export interface MiniWechatClient {
    readonly call: (options: MiniWechatCallOptions) => Promise<MiniWechatCallResult>
}

/** 客户端配置：超时必填，测试可注入 fetchImpl */
export interface MiniWechatClientOptions {
    readonly timeoutMs?: number
    readonly fetchImpl?: MiniWechatFetch
}

/** 判断普通对象：排除 null 与数组 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 查询串只接受标量：对象与数组必须由能力声明为 JSON body */
function toQueryValue(key: string, value: unknown): string {
    if (typeof value === 'string') return value
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    if (typeof value === 'boolean') return value ? '1' : '0'
    throw new WechatApiError({
        code: 'WECHAT_INPUT_INVALID',
        message: `参数 ${key} 只能是字符串、数字或布尔值`,
        kind: 'input',
    })
}

/** 收集查询参数：只有 query 能力把 params 放入查询串 */
function collectQuery(spec: MiniCapabilitySpec, params: Readonly<Record<string, unknown>>): Record<string, string> {
    if (spec.body !== 'query') return {}
    const query: Record<string, string> = {}
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null) continue
        query[key] = toQueryValue(key, value)
    }
    return query
}

/** 构造请求：校验 token → 收集参数 → 拼固定域名 URL → 生成请求体与请求头 */
function buildRequest(spec: MiniCapabilitySpec, options: MiniWechatCallOptions): { url: string; init: RequestInit } {
    const params = options.params ?? {}
    if (spec.requiresToken && (options.accessToken === undefined || options.accessToken === null || options.accessToken.length === 0)) {
        throw new WechatApiError({ code: 'WECHAT_TOKEN_MISSING', message: '缺少接口调用凭据', kind: 'input' })
    }
    const query = collectQuery(spec, params)
    if (spec.requiresToken && options.accessToken !== null && options.accessToken !== undefined) {
        query['access_token'] = options.accessToken
    }
    const search = new URLSearchParams(query).toString()
    const url = search.length === 0 ? `${MINI_API_BASE_URL}${spec.path}` : `${MINI_API_BASE_URL}${spec.path}?${search}`
    const headers: Record<string, string> = {}
    let body: string | undefined
    if (spec.body === 'json') {
        headers['Content-Type'] = 'application/json; charset=utf-8'
        body = JSON.stringify(params)
    }
    return {
        url,
        init: {
            method: spec.method,
            headers,
            body,
            // 禁止跨站跟随：query 中的 access_token 不得被带到重定向目标
            redirect: 'error',
        },
    }
}

/** 解析 JSON 响应并检查 errcode：errcode 非 0 一律抛归一错误 */
function parseJsonPayload(text: string): Record<string, unknown> {
    if (text.length === 0) return {}
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch (error) {
        throw new WechatApiError({
            code: 'WECHAT_RESPONSE_INVALID',
            message: '微信接口返回了无法解析的内容',
            kind: 'business',
            cause: error,
        })
    }
    if (!isRecord(parsed)) {
        throw new WechatApiError({ code: 'WECHAT_RESPONSE_INVALID', message: '微信接口返回结构不合法' })
    }
    const errcode = parsed['errcode']
    if (typeof errcode === 'number' && errcode !== 0) {
        throw fromErrcode(errcode)
    }
    return parsed
}

/** 解析响应：HTTP 失败直接抛错；raw 能力按 content-type 返回二进制或 JSON */
async function parseResponse(response: Response, spec: MiniCapabilitySpec): Promise<MiniWechatCallResult> {
    if (!response.ok) {
        throw new WechatApiError({
            code: 'WECHAT_HTTP_ERROR',
            message: `微信接口返回 HTTP ${String(response.status)}`,
            retryable: response.status >= 500,
            kind: 'network',
        })
    }
    const contentType = response.headers.get('content-type')
    if (spec.raw === true && contentType !== null && !contentType.includes('json')) {
        return { payload: null, raw: new Uint8Array(await response.arrayBuffer()), contentType }
    }
    const text = await response.text()
    return { payload: parseJsonPayload(text), raw: null, contentType }
}

/**
 * 创建小程序接口客户端。
 * @param options 超时与可选 fetch 注入
 * @returns 按能力白名单调用官方接口的客户端
 */
export function createMiniWechatClient(options: MiniWechatClientOptions = {}): MiniWechatClient {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) {
        throw new WechatApiError({
            code: 'WECHAT_CLIENT_CONFIG_INVALID',
            message: '请求超时必须是 100–60000 的整数',
            kind: 'input',
        })
    }
    const defaultFetch: MiniWechatFetch = (input, init): Promise<Response> => fetch(input, init)
    const fetchImpl = options.fetchImpl ?? defaultFetch

    async function call(callOptions: MiniWechatCallOptions): Promise<MiniWechatCallResult> {
        const spec = getMiniCapability(callOptions.capability)
        if (spec === null) {
            throw new WechatApiError({ code: 'CAPABILITY_UNKNOWN', message: '未登记该微信能力', kind: 'input' })
        }
        const request = buildRequest(spec, callOptions)
        let response: Response
        try {
            response = await fetchImpl(request.url, {
                ...request.init,
                signal: AbortSignal.timeout(timeoutMs),
            })
        } catch (error) {
            throw new WechatApiError({
                code: 'WECHAT_NETWORK_ERROR',
                message: '微信接口网络异常',
                retryable: true,
                kind: 'network',
                cause: error,
            })
        }
        return parseResponse(response, spec)
    }

    return { call }
}
