/**
 * 上传与参数收集：把能力路由的请求体与查询串归一为网关入参。
 * 复用约定：字段读取委托 ./fields，上传字节交给 wechat-mp 构造 multipart。
 * 关键约束：上传体先按长度粗判再解码，超限直接 413；文件字段不得留在查询串参数中。
 */
import { readBody, readObjectField, readStringField } from './fields'
import type { RouteContext } from '../../../packages/runtime/src/core'
import type { WechatUploadPart } from '../../../packages/wechat-mp/src'
import type { WechatScope } from '../middleware'
import type { CapabilityRouteOptions } from './shared'
import { MAX_UPLOAD_BYTES } from '../lib/constants'
import { WechatRequestError } from '../lib/response'

/** 上传体字段名：文件 base64 与元信息 */
const UPLOAD_FIELDS = ['fileBase64', 'filename', 'contentType', 'field', 'description'] as const

/** 解码上传体：长度粗判 → base64 校验 → 字节上限 */
function readUpload(body: Record<string, unknown>): WechatUploadPart {
    const fileBase64 = readStringField(body, 'fileBase64') ?? ''
    if (fileBase64.length === 0) {
        throw new WechatRequestError(400, 'UPLOAD_INVALID', '缺少 fileBase64 字段')
    }
    if (fileBase64.length > Math.ceil(MAX_UPLOAD_BYTES * 4 / 3)) {
        throw new WechatRequestError(413, 'PAYLOAD_TOO_LARGE', '上传内容超过大小上限')
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(fileBase64)) {
        throw new WechatRequestError(400, 'UPLOAD_INVALID', 'fileBase64 不是合法 base64')
    }
    const data = Buffer.from(fileBase64, 'base64')
    if (data.byteLength > MAX_UPLOAD_BYTES) {
        throw new WechatRequestError(413, 'PAYLOAD_TOO_LARGE', '上传内容超过大小上限')
    }
    const description = readObjectField(body, 'description')
    return {
        field: readStringField(body, 'field') ?? 'media',
        filename: readStringField(body, 'filename') ?? 'upload.bin',
        contentType: readStringField(body, 'contentType') ?? 'application/octet-stream',
        data,
        ...(description === undefined ? {} : { extraFields: { description: JSON.stringify(description) } }),
    }
}

/** 按选项收集参数与可选上传件 */
export function collectParams(
    ctx: RouteContext<WechatScope>,
    options: CapabilityRouteOptions,
): { params: Record<string, unknown>; upload: WechatUploadPart | undefined } {
    const source = options.paramSource ?? (options.method === 'GET' || options.method === 'DELETE' ? 'query' : 'body')
    let params: Record<string, unknown> = {}
    if (source === 'body') {
        params = readBody(ctx.request)
    } else if (source === 'query') {
        for (const [key, value] of Object.entries(ctx.request.query)) {
            if (key === 'raw') continue
            params[key] = value
        }
    }
    for (const spec of options.pathParams ?? []) {
        const param = typeof spec === 'string' ? spec : spec.param
        const field = typeof spec === 'string' ? spec : spec.field
        const value = ctx.params[param]
        if (value !== undefined) params[field] = value
    }
    if (options.acceptsUpload !== true) return { params, upload: undefined }
    const upload = readUpload(params)
    for (const field of UPLOAD_FIELDS) delete params[field]
    return { params, upload }
}
