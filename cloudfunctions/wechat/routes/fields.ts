/**
 * 请求字段读取：请求体、分页参数与常见字段类型的归一入口。
 * 复用约定：JSON 与分页解析取自 runtime/middleware；与 lib/record-fields.ts 的数据库文档读取语义不同，不合并。
 * 关键约束：仅做类型判定与缺省回落，必填缺失抛 400 输入错误。
 */
import { parseJsonObject, parseLimitParam, parsePositiveIntParam } from '../../../packages/runtime/src/middleware'
import { WechatRequestError } from '../lib/response'

/** 读取字符串字段 */
export function readStringField(body: Record<string, unknown>, key: string): string | undefined {
    const value = body[key]
    return typeof value === 'string' ? value : undefined
}

/** 读取必填字符串：缺失或空串抛 400 */
export function requireStringField(body: Record<string, unknown>, key: string): string {
    const value = readStringField(body, key)
    if (value === undefined || value.length === 0) {
        throw new WechatRequestError(400, 'PARAMS_INVALID', `缺少 ${key}`)
    }
    return value
}

/** 读取数字字段 */
export function readNumberField(body: Record<string, unknown>, key: string): number | undefined {
    const value = body[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 读取布尔字段 */
export function readBooleanField(body: Record<string, unknown>, key: string): boolean | undefined {
    const value = body[key]
    return typeof value === 'boolean' ? value : undefined
}

/** 读取对象字段：数组与 null 视为缺失 */
export function readObjectField(body: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
    const value = body[key]
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    return { ...value }
}

/** 读取请求体 JSON 对象：空体返回空对象，非法 JSON 由 parseJsonObject 抛 400 */
export function readBody(request: { readonly rawBody: string }): Record<string, unknown> {
    return parseJsonObject(request.rawBody)
}

/** 分页参数：limit 默认 20、上限 100；offset 缺省 0 */
export function readPagination(query: Readonly<Record<string, string>>): { limit: number; skip: number } {
    return {
        limit: parseLimitParam(query['limit'], 20, 100),
        skip: parsePositiveIntParam(query['offset'], 'offset') ?? 0,
    }
}
