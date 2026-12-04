/**
 * 微信接口客户端：按能力表发起请求，归一网络错误并委托协议层解析响应。
 * 复用约定：请求构造与响应解析分别来自 protocol/request 与 protocol/response；
 * 传输契约集中在 types，本文件只负责 fetch 生命周期与超时信号。
 * 关键约束：只请求固定 baseUrl 与白名单路径；超时必设且构造期校验；上游 errmsg 不回显。
 */
import { getCapability } from './capabilities'
import { WechatApiError } from './errors'
import { buildWechatRequest, normalizeBaseUrl } from './protocol/request'
import { parseWechatResponse } from './protocol/response'
import type { WechatCallOptions, WechatCallResult, WechatClient, WechatClientOptions, WechatFetch } from './types'

export type {
    WechatCallOptions,
    WechatCallResult,
    WechatClient,
    WechatClientOptions,
    WechatFetch,
    WechatUploadPart,
} from './types'

/** 创建微信客户端：除 fetch 外不持有可变状态，可安全跨请求复用 */
export function createWechatClient(options: WechatClientOptions): WechatClient {
    if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 100 || options.timeoutMs > 60_000) {
        throw new WechatApiError({
            code: 'WECHAT_CLIENT_CONFIG_INVALID',
            message: '请求超时必须是 100–60000 的整数',
            kind: 'input',
        })
    }
    if (!/^https?:\/\/[^\s]+$/u.test(options.baseUrl)) {
        throw new WechatApiError({
            code: 'WECHAT_CLIENT_CONFIG_INVALID',
            message: '接口域名不合法',
            kind: 'input',
        })
    }
    const baseUrl = normalizeBaseUrl(options.baseUrl)
    const defaultFetch: WechatFetch = (input, init): Promise<Response> => fetch(input, init)
    const fetchImpl = options.fetchImpl ?? defaultFetch

    async function call(callOptions: WechatCallOptions): Promise<WechatCallResult> {
        const spec = getCapability(callOptions.capability)
        if (spec === null) {
            throw new WechatApiError({ code: 'CAPABILITY_UNKNOWN', message: '未登记该微信能力', kind: 'input' })
        }
        const request = buildWechatRequest(baseUrl, spec, callOptions)
        let response: Response
        try {
            response = await fetchImpl(request.url, {
                ...request.init,
                signal: AbortSignal.timeout(options.timeoutMs),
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
        return parseWechatResponse(response, spec)
    }

    return { call }
}
