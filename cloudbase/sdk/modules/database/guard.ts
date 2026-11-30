/**
 * NoSQL 查询参数安全校验：集合名、文档 ID、过滤条件、写入载荷与分页参数。
 * 复用约定：纯函数、无副作用，由数据库服务在每次调用底层 SDK 前统一调用；
 * 失败统一抛 CloudBaseSdkError（DB_* 错误码），与上层异常处理口径一致。
 * 关键约束：拒绝 $where/$regex 等危险操作符与深层嵌套，钳制 limit/skip 防止全量导出；
 * 写入载荷禁止携带 _openid（官方由 SDK 按登录身份自动维护），更新/覆盖禁止携带 _id。
 */
import { CloudBaseSdkError, isRecord } from '../../core'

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
    if (name.trim().length === 0) {
        throw new CloudBaseSdkError('DB_INVALID_COLLECTION', 'database', '集合名称不能为空')
    }
    if (name.startsWith('_')) {
        throw new CloudBaseSdkError('DB_INVALID_COLLECTION', 'database', `集合名称不能以下划线开头: ${name}`)
    }
    if (!COLLECTION_NAME_PATTERN.test(name)) {
        throw new CloudBaseSdkError('DB_INVALID_COLLECTION', 'database', `无效的集合名称: ${name}`)
    }
}

/** 校验文档 ID：非空、无路径穿越字符 */
export function validateDocId(id: string): void {
    if (id.trim().length === 0) {
        throw new CloudBaseSdkError('DB_INVALID_DOC_ID', 'database', '文档 ID 不能为空')
    }
    if (id.includes('/') || id.includes('..') || id.includes('\\')) {
        throw new CloudBaseSdkError('DB_INVALID_DOC_ID', 'database', `文档 ID 包含非法字符: ${id}`)
    }
    if (!DOC_ID_PATTERN.test(id)) {
        throw new CloudBaseSdkError('DB_INVALID_DOC_ID', 'database', `无效的文档 ID: ${id}`)
    }
}

/** 递归校验过滤条件：检测危险操作符、嵌套深度与键数上限 */
export function validateFilter(filter: Record<string, unknown>, depth = 0): void {
    if (depth > MAX_FILTER_DEPTH) {
        throw new CloudBaseSdkError('DB_INVALID_FILTER', 'database', `过滤器嵌套深度超过上限 ${MAX_FILTER_DEPTH}`)
    }
    const keys = Object.keys(filter)
    if (keys.length > MAX_FILTER_KEYS) {
        throw new CloudBaseSdkError('DB_INVALID_FILTER', 'database', `过滤器键数超过上限 ${MAX_FILTER_KEYS}`)
    }
    for (const key of keys) {
        const lower = key.toLowerCase()
        if (FORBIDDEN_OPERATORS.has(lower)) {
            throw new CloudBaseSdkError('DB_INVALID_FILTER', 'database', `禁止的查询操作符: ${key}`)
        }
        checkValue(filter[key], depth + 1)
    }
}

/** 递归检查任意层级的数组与对象，防止深层嵌套绕过操作符黑名单 */
function checkValue(value: unknown, depth: number): void {
    if (depth > MAX_FILTER_DEPTH) {
        throw new CloudBaseSdkError('DB_INVALID_FILTER', 'database', `过滤器嵌套深度超过上限 ${MAX_FILTER_DEPTH}`)
    }
    if (Array.isArray(value)) {
        for (const item of value) checkValue(item, depth + 1)
        return
    }
    if (isRecord(value)) validateFilter(value, depth)
}

/**
 * 校验写入载荷：非空；禁止手写 _openid；更新/覆盖时禁止携带 _id。
 * @param data 待写入数据
 * @param options.allowId 是否允许 _id（add 场景项目约定用于判定主键冲突）
 * @throws CloudBaseSdkError 载荷非法时抛出 DB_INVALID_PAYLOAD / DB_OPENID_IMMUTABLE / DB_ID_IMMUTABLE
 */
export function validateWriteData(data: Record<string, unknown>, options?: { allowId?: boolean }): void {
    if (Object.keys(data).length === 0) {
        throw new CloudBaseSdkError('DB_INVALID_PAYLOAD', 'database', '写入数据不能为空')
    }
    if ('_openid' in data) {
        throw new CloudBaseSdkError(
            'DB_OPENID_IMMUTABLE',
            'database',
            '写入数据不得包含 _openid：该字段由 SDK 按当前登录身份自动维护',
        )
    }
    if (options?.allowId !== true && '_id' in data) {
        throw new CloudBaseSdkError('DB_ID_IMMUTABLE', 'database', '写入数据不得包含 _id：主键请通过 doc(id) 指定')
    }
}

/**
 * 校验字段投影：键名合法，值只能为布尔或 0/1。
 * @throws CloudBaseSdkError 投影非法时抛出 DB_INVALID_PROJECTION
 */
export function validateProjection(projection: Record<string, boolean | 0 | 1>): void {
    const keys = Object.keys(projection)
    if (keys.length === 0) {
        throw new CloudBaseSdkError('DB_INVALID_PROJECTION', 'database', '字段投影不能为空')
    }
    for (const key of keys) {
        if (!ORDER_FIELD_PATTERN.test(key)) {
            throw new CloudBaseSdkError('DB_INVALID_PROJECTION', 'database', `无效的投影字段: ${key}`)
        }
        const value = projection[key]
        if (value !== true && value !== false && value !== 0 && value !== 1) {
            throw new CloudBaseSdkError('DB_INVALID_PROJECTION', 'database', `投影字段 ${key} 的值非法`)
        }
    }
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
    if (field.length === 0 || field.length > 64) {
        throw new CloudBaseSdkError('DB_INVALID_ORDER_BY', 'database', '排序字段名无效')
    }
    if (!ORDER_FIELD_PATTERN.test(field)) {
        throw new CloudBaseSdkError('DB_INVALID_ORDER_BY', 'database', `无效的排序字段名: ${field}`)
    }
}
