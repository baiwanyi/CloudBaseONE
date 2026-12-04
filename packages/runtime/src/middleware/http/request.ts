/**
 * 请求事件归一：头/路径/查询串归一、原始体解码与计量、平台事件转请求快照。
 * 复用约定：只依赖本目录类型与 isRecord，不读取环境变量、不访问数据库；
 * JSON 解析与形状校验见 json.ts，分页参数解析见 params.ts，三者互不依赖。
 * 关键约束：请求体一律按 isBase64Encoded 解码后再按 UTF-8 计算字节数，超出上限直接抛 413 输入错误；
 * 头键统一小写并过滤危险键，避免原型链污染影响下游读取。
 */
import type { CloudFunctionRequest, HttpEvent } from './types'
import { HttpInputError } from '../errors'
import { isRecord } from '../guards'

/** 请求体默认上限：平台承载上限，略低于适配层 8 MiB 硬限，保证网络层先于业务层生效 */
export const DEFAULT_MAX_BODY_BYTES = 5.5 * 1024 * 1024

/** 头部危险键：小写形态命中时一律丢弃，避免污染原型链 */
const FORBIDDEN_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** 字符串记录归一选项 */
interface StringRecordOptions {
    /** 是否把键转为小写 */
    readonly lowerKeys?: boolean
    /** 需要丢弃的键集合（已按目标大小写归一） */
    readonly forbiddenKeys?: ReadonlySet<string>
}

/** 遍历源记录，仅保留字符串值；按选项小写化键并过滤危险键 */
function normalizeStringRecord(
    source: Record<string, string | undefined> | undefined,
    options: StringRecordOptions = {},
): Record<string, string> {
    // 无原型对象：避免 __proto__ 等键触发原型 setter 被静默丢弃或污染结果
    const result: Record<string, string> = Object.create(null) as Record<string, string>
    if (source === undefined) {
        return result
    }
    for (const [key, value] of Object.entries(source)) {
        if (typeof value !== 'string') {
            continue
        }
        const normalizedKey = options.lowerKeys === true ? key.toLowerCase() : key
        if (options.forbiddenKeys?.has(normalizedKey) === true) {
            continue
        }
        result[normalizedKey] = value
    }
    return result
}

/**
 * 归一请求头：键统一转小写，丢弃非字符串取值。
 * 平台对头键大小写保留不确定，业务读取时只需使用小写键。
 */
export function normalizeHeaders(headers: Record<string, string | undefined> | undefined): Record<string, string> {
    return normalizeStringRecord(headers, { lowerKeys: true, forbiddenKeys: FORBIDDEN_HEADER_KEYS })
}

/**
 * 剥掉路径前缀。
 * 只识别 `${prefix}/` 形式：`/cloudbase` 本身不剥，`/cloudbase/a` 剥为 `/a`，`/cloudbase/` 剥为 `/`。
 * 该语义与常见网关的挂载路径一致，避免把业务路径 `/cloudbasex` 误判为挂载路径。
 */
export function stripPathPrefix(path: string, prefix: string): string {
    if (prefix.length === 0) {
        return path
    }
    const marker = `${prefix}/`
    if (!path.startsWith(marker)) {
        return path
    }
    const rest = path.slice(prefix.length)
    return rest.length === 0 ? '/' : rest
}

/** 归一路径：去掉查询串，再按需剥掉挂载前缀 */
export function normalizePath(rawPath: string, prefix = ''): string {
    const withoutQuery = rawPath.split('?')[0] ?? ''
    const withoutPrefix = stripPathPrefix(withoutQuery, prefix)
    return withoutPrefix.length === 0 ? '/' : withoutPrefix
}

/** 归一查询串：只保留字符串取值，键保持平台原始大小写 */
export function normalizeQuery(queryString: Record<string, string | undefined> | undefined): Record<string, string> {
    return normalizeStringRecord(queryString)
}

/**
 * 读取原始请求体。
 * 平台可能以 base64 传输（isBase64Encoded=true），统一解码为 UTF-8 文本；
 * bodyBytes 按解码后的 UTF-8 字节数计量，供体积上限判定与日志使用。
 * 传入 maxBodyBytes 时先按编码长度粗判，避免超大 base64 先解码再拒绝造成内存放大。
 */
export function readRawBody(
    event: HttpEvent,
    maxBodyBytes?: number,
): { rawBody: string; bodyBytes: number } {
    const raw = typeof event.body === 'string' ? event.body : ''
    const isBase64 = event.isBase64Encoded === true
    const body = isBase64 ? raw.replace(/[\t\n\v\f\r ]/gu, '') : raw
    if (isBase64) {
        if (maxBodyBytes !== undefined && body.length > Math.ceil(maxBodyBytes * 4 / 3)) {
            throw new HttpInputError(`请求体超过 ${maxBodyBytes} 字节上限`, 413)
        }
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(body)) {
            throw new HttpInputError('请求体不是合法的 base64 编码')
        }
    }
    const rawBody = isBase64 ? Buffer.from(body, 'base64').toString('utf8') : body
    return { rawBody, bodyBytes: Buffer.byteLength(rawBody, 'utf8') }
}

/** 请求构建选项：入口工厂注入的路径前缀、元信息与可插拔解析钩子 */
export interface RequestBuildOptions {
    readonly pathPrefix: string
    readonly requestId: string
    readonly startedAt: number
    readonly digestBody: ((rawBody: string) => string) | undefined
    readonly resolveClientIp: (event: unknown) => string | null
    /** 请求体字节上限：超限抛 413 输入错误；undefined 表示不限制（仅测试与特殊入口使用） */
    readonly maxBodyBytes: number | undefined
}

/** 把平台事件归一为请求快照：路径去查询串并剥前缀、头键小写、请求体解码计量并判限 */
export function buildCloudFunctionRequest(event: unknown, options: RequestBuildOptions): CloudFunctionRequest {
    const httpEvent: HttpEvent = isRecord(event) ? event : {}
    const method = (typeof httpEvent.httpMethod === 'string' ? httpEvent.httpMethod : 'GET').toUpperCase()
    const rawPath = typeof httpEvent.path === 'string' ? httpEvent.path : '/'
    const { rawBody, bodyBytes } = readRawBody(httpEvent, options.maxBodyBytes)
    if (options.maxBodyBytes !== undefined && bodyBytes > options.maxBodyBytes) {
        throw new HttpInputError(`请求体超过 ${options.maxBodyBytes} 字节上限`, 413)
    }
    const bodyDigest = options.digestBody === undefined ? '' : options.digestBody(rawBody)
    return {
        event,
        requestId: options.requestId,
        startedAt: options.startedAt,
        method,
        rawPath: rawPath.split('?')[0] ?? rawPath,
        path: normalizePath(rawPath, options.pathPrefix),
        headers: normalizeHeaders(httpEvent.headers),
        query: normalizeQuery(httpEvent.queryString),
        rawBody,
        bodyBytes,
        bodyDigest,
        clientIp: options.resolveClientIp(event),
    }
}
