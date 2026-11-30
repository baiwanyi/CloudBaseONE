/**
 * NoSQL 查询参数安全校验：集合名、文档 ID、过滤条件与分页参数。
 * 复用约定：纯函数、无副作用，由数据库服务在每次调用底层 SDK 前统一调用。
 * 关键约束：拒绝 $where/$regex 等危险操作符与深层嵌套，钳制 limit/skip 防止全量导出。
 */

const COLLECTION_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const DOC_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
const ORDER_FIELD_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.]*$/
const FORBIDDEN_OPERATORS = new Set([
    '$where',
    '$regex',
    '$expr',
    '$function',
    '$lookup',
    '$graphLookup',
    '$facet',
    '$bucket',
    '$bucketAuto',
])
const MAX_QUERY_LIMIT = 1000
const MAX_QUERY_SKIP = 10000
const MAX_FILTER_DEPTH = 10
const MAX_FILTER_KEYS = 100

/** 校验集合名：非空、不以 _ 开头、仅允许字母数字与 -_ */
export function validateCollectionName(name: string): void {
    if (!name) throw new Error('集合名称不能为空')
    if (name.startsWith('_')) throw new Error(`集合名称不能以下划线开头: ${name}`)
    if (!COLLECTION_NAME_PATTERN.test(name)) throw new Error(`无效的集合名称: ${name}`)
}

/** 校验文档 ID：非空、无路径穿越字符 */
export function validateDocId(id: string): void {
    if (!id) throw new Error('文档 ID 不能为空')
    if (id.includes('/') || id.includes('..') || id.includes('\\')) {
        throw new Error(`文档 ID 包含非法字符: ${id}`)
    }
    if (!DOC_ID_PATTERN.test(id)) throw new Error(`无效的文档 ID: ${id}`)
}

/** 递归校验过滤条件：检测危险操作符、嵌套深度与键数上限 */
export function validateFilter(filter: Record<string, unknown>, depth = 0): void {
    if (depth > MAX_FILTER_DEPTH) throw new Error(`过滤器嵌套深度超过上限 ${MAX_FILTER_DEPTH}`)
    const keys = Object.keys(filter)
    if (keys.length > MAX_FILTER_KEYS) throw new Error(`过滤器键数超过上限 ${MAX_FILTER_KEYS}`)
    for (const key of keys) {
        const lower = key.toLowerCase()
        if (FORBIDDEN_OPERATORS.has(lower)) throw new Error(`禁止的查询操作符: ${key}`)
        checkValue(filter[key], depth + 1)
    }
}

/** 递归检查任意层级的数组与对象，防止深层嵌套绕过操作符黑名单 */
function checkValue(value: unknown, depth: number): void {
    if (depth > MAX_FILTER_DEPTH) throw new Error(`过滤器嵌套深度超过上限 ${MAX_FILTER_DEPTH}`)
    if (Array.isArray(value)) {
        for (const item of value) checkValue(item, depth + 1)
        return
    }
    if (isPlain(value)) validateFilter(value, depth)
}

function isPlain(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 钳制 limit：undefined/NaN 回退 20，负数回退 0，上限 1000 */
export function sanitizeLimit(limit: number | undefined): number {
    if (limit === undefined || Number.isNaN(limit)) return 20
    if (limit <= 0) return 0
    return Math.min(limit, MAX_QUERY_LIMIT)
}

/** 钳制 skip：undefined/NaN/负数回退 0，上限 10000 */
export function sanitizeSkip(skip: number | undefined): number {
    if (skip === undefined || Number.isNaN(skip) || skip < 0) return 0
    return Math.min(skip, MAX_QUERY_SKIP)
}

/** 校验排序字段名：字母开头，最多 64 字符 */
export function validateOrderBy(field: string): void {
    if (!field || field.length > 64) throw new Error('排序字段名无效')
    if (!ORDER_FIELD_PATTERN.test(field)) throw new Error(`无效的排序字段名: ${field}`)
}
