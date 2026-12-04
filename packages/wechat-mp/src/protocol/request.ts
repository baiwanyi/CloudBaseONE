/**
 * 请求构造层：把能力声明与调用参数转成 fetch 的 URL 与初始化选项。
 * 复用约定：能力路径取自 capabilities，参数形态取自 types，错误归一取自 errors。
 * 关键约束：只拼接白名单路径；查询串只接受标量；multipart 在服务端由内置 FormData 构造，
 * 不解析外部表单；不得把 access_token 之外的凭据写入 URL。
 */
import { WechatApiError } from '../errors'
import { type CapabilitySpec, type WechatBodyKind, type WechatCallOptions, type WechatUploadPart } from '../types'

/** 构造结果：URL 与 fetch 初始化选项（signal 由传输层补充） */
export interface WechatRequest {
    readonly url: string
    readonly init: RequestInit
}

/** 去掉 baseUrl 末尾斜杠，避免拼出双斜杠路径 */
export function normalizeBaseUrl(baseUrl: string): string {
    return baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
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

/** 按能力声明构造请求体：JSON 或 multipart；无体能力返回 undefined */
function buildRequestBody(
    spec: { readonly body: WechatBodyKind },
    params: Readonly<Record<string, unknown>>,
    upload: WechatUploadPart | undefined,
): { body: string | FormData | undefined; contentType: string | null } {
    if (spec.body === 'json') {
        return { body: JSON.stringify(params), contentType: 'application/json; charset=utf-8' }
    }
    if (spec.body === 'multipart') {
        if (upload === undefined) {
            throw new WechatApiError({ code: 'WECHAT_INPUT_INVALID', message: '该能力需要上传文件', kind: 'input' })
        }
        // Blob 要求非共享底层缓冲：复制一份，避免调用方传入 SharedArrayBuffer 型视图
        const bytes = new Uint8Array(upload.data.length)
        bytes.set(upload.data)
        const form = new FormData()
        form.append(upload.field, new Blob([bytes], { type: upload.contentType }), upload.filename)
        for (const [key, value] of Object.entries(upload.extraFields ?? {})) {
            form.append(key, value)
        }
        return { body: form, contentType: null }
    }
    return { body: undefined, contentType: null }
}

/** 查询串字段：json 与 none 能力的参数不进入 URL；multipart 的 type 等标量也走 query */
function collectQuery(spec: { readonly body: WechatBodyKind }, params: Readonly<Record<string, unknown>>): Record<string, string> {
    if (spec.body !== 'query' && spec.body !== 'multipart') return {}
    const query: Record<string, string> = {}
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null) continue
        query[key] = toQueryValue(key, value)
    }
    return query
}

/** 构造请求：校验 token → 收集参数 → 拼 URL → 生成请求体与请求头 */
export function buildWechatRequest(baseUrl: string, spec: CapabilitySpec, options: WechatCallOptions): WechatRequest {
    const params = options.params ?? {}
    if (spec.requiresToken && (options.accessToken === undefined || options.accessToken === null || options.accessToken.length === 0)) {
        throw new WechatApiError({ code: 'WECHAT_TOKEN_MISSING', message: '缺少接口调用凭据', kind: 'input' })
    }
    const query = collectQuery(spec, params)
    if (spec.requiresToken && options.accessToken !== null && options.accessToken !== undefined) {
        query['access_token'] = options.accessToken
    }
    const search = new URLSearchParams(query).toString()
    const url = search.length === 0
        ? `${baseUrl}${spec.path}`
        : `${baseUrl}${spec.path}?${search}`
    const { body, contentType } = buildRequestBody(spec, params, options.upload)
    const headers: Record<string, string> = {}
    if (contentType !== null) headers['Content-Type'] = contentType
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
