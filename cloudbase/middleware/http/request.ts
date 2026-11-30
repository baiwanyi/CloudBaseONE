/**
 * 请求解析层：头/路径/查询串归一、原始体解码与计量、JSON 形状校验、分页参数解析。
 * 复用约定：只依赖 Node 内置 Buffer 与本目录类型，不读取环境变量、不访问数据库；解析失败统一抛
 * HttpInputError，由业务在错误归一阶段映射为 400，从而不把中间件绑定到业务错误码表。
 * 关键约束：请求体一律按 isBase64Encoded 解码后再按 UTF-8 计算字节数；JSON 解析必须限制嵌套
 * 深度与键总数，避免解析炸弹；非法 JSON 与非对象请求体各自给出固定文案，便于客户端定位。
 */
import type { CloudFunctionRequest, HttpEvent } from './types'
import { HttpInputError } from '../errors'
import { isRecord } from '../guards'

/** JSON 嵌套深度默认上限 */
export const DEFAULT_MAX_JSON_DEPTH = 8

/** JSON 键数量默认上限 */
export const DEFAULT_MAX_JSON_KEYS = 200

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
    const result: Record<string, string> = {}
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

/** JSON 形状限制：允许业务按接口收紧 */
export interface JsonShapeLimits {
    /** 嵌套层级上限，默认 DEFAULT_MAX_JSON_DEPTH */
    readonly maxDepth?: number
    /** 键数量上限，默认 DEFAULT_MAX_JSON_KEYS */
    readonly maxKeys?: number
}

/** 形状校验的累计计数器 */
interface ShapeCounter {
    keys: number
}

/** 累加键数并返回超限文案；恰好等于上限时不报错 */
function accumulateKeys(counter: ShapeCounter, count: number, maxKeys: number): string | null {
    counter.keys += count
    return counter.keys > maxKeys ? `请求体字段数量超过 ${maxKeys} 个` : null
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
 * 只识别 `${prefix}/` 形式：`/wechat` 本身不剥，`/wechat/a` 剥为 `/a`，`/wechat/` 剥为 `/`。
 * 该语义与常见网关的挂载路径一致，避免把业务路径 `/wechatx` 误判为挂载路径。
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
    const withoutQuery = rawPath.split('?')[0] ?? rawPath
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
 */
export function readRawBody(event: HttpEvent): { rawBody: string; bodyBytes: number } {
    const body = typeof event.body === 'string' ? event.body : ''
    const rawBody = event.isBase64Encoded === true ? Buffer.from(body, 'base64').toString('utf8') : body
    return { rawBody, bodyBytes: Buffer.byteLength(rawBody, 'utf8') }
}

/** 请求构建选项：入口工厂注入的路径前缀、元信息与可插拔解析钩子 */
export interface RequestBuildOptions {
    readonly pathPrefix: string
    readonly requestId: string
    readonly startedAt: number
    readonly digestBody: ((rawBody: string) => string) | undefined
    readonly resolveClientIp: (event: unknown) => string | null
}

/** 把平台事件归一为请求快照：路径去查询串并剥前缀、头键小写、请求体解码计量 */
export function buildCloudFunctionRequest(event: unknown, options: RequestBuildOptions): CloudFunctionRequest {
    const httpEvent: HttpEvent = isRecord(event) ? event : {}
    const method = (typeof httpEvent.httpMethod === 'string' ? httpEvent.httpMethod : 'GET').toUpperCase()
    const rawPath = typeof httpEvent.path === 'string' ? httpEvent.path : '/'
    const { rawBody, bodyBytes } = readRawBody(httpEvent)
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

/**
 * 递归校验 JSON 形状：返回错误描述，合法时返回 null。
 * 同时累计键总数并在超限时立即返回，避免宽对象把遍历成本放大到不可控。
 */
export function inspectJsonShape(value: unknown, depth: number, counter: ShapeCounter, limits: JsonShapeLimits = {}): string | null {
    const maxDepth = limits.maxDepth ?? DEFAULT_MAX_JSON_DEPTH
    const maxKeys = limits.maxKeys ?? DEFAULT_MAX_JSON_KEYS
    if (depth > maxDepth) {
        return `请求体嵌套层级超过 ${maxDepth} 层`
    }
    if (Array.isArray(value)) {
        const limitError = accumulateKeys(counter, value.length, maxKeys)
        if (limitError !== null) {
            return limitError
        }
        for (const item of value) {
            const error = inspectJsonShape(item, depth + 1, counter, limits)
            if (error !== null) {
                return error
            }
        }
        return null
    }
    if (typeof value !== 'object' || value === null) {
        return null
    }
    const entries = Object.entries(value)
    const limitError = accumulateKeys(counter, entries.length, maxKeys)
    if (limitError !== null) {
        return limitError
    }
    for (const [, item] of entries) {
        const error = inspectJsonShape(item, depth + 1, counter, limits)
        if (error !== null) {
            return error
        }
    }
    return null
}

/**
 * 解析 JSON 对象请求体：空体视为空对象，非法 JSON、非对象、超深或超宽都抛 HttpInputError。
 * 只接受普通对象（拒绝数组与 null），避免业务在多分支里重复做类型判定。
 */
export function parseJsonObject(rawBody: string, limits: JsonShapeLimits = {}): Record<string, unknown> {
    if (rawBody.trim().length === 0) {
        return {}
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(rawBody)
    } catch {
        throw new HttpInputError('请求体不是合法的 JSON')
    }
    if (!isRecord(parsed)) {
        throw new HttpInputError('请求体必须是 JSON 对象')
    }
    const shapeError = inspectJsonShape(parsed, 0, { keys: 0 }, limits)
    if (shapeError !== null) {
        throw new HttpInputError(shapeError)
    }
    return parsed
}

/** 严格解析正整数：仅接受纯数字串，拒绝 12abc / 3.5 / 负数等宽松截断形态 */
function parseStrictPositiveInt(raw: string, label: string): number {
    if (!/^\d+$/.test(raw)) {
        throw new HttpInputError(`${label} 须为正整数`)
    }
    const parsed = Number(raw)
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new HttpInputError(`${label} 须为正整数`)
    }
    return parsed
}

/**
 * 解析分页 limit：缺省取 fallback，非法值抛 HttpInputError，超过 max 时截断。
 * label 只用于错误文案，默认 'limit'，便于同参数名复用到其它分页字段。
 */
export function parseLimitParam(raw: string | undefined, fallback: number, max: number, label = 'limit'): number {
    if (raw === undefined) {
        return fallback
    }
    return Math.min(parseStrictPositiveInt(raw, label), max)
}

/** 解析正整数参数：缺省或空串返回 null，非法值抛 HttpInputError */
export function parsePositiveIntParam(raw: string | undefined, label: string): number | null {
    if (raw === undefined || raw.length === 0) {
        return null
    }
    return parseStrictPositiveInt(raw, label)
}
