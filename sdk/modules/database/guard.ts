/**
 * NoSQL 查询参数安全校验：集合名、文档 ID、过滤条件、写入载荷与分页参数。
 * 复用约定：纯函数、无副作用，由数据库服务在每次调用底层 SDK 前统一调用；失败统一抛 DB_* 错误。
 * 关键约束：递归拒绝危险操作符、保留字段与超限嵌套/键数；钳制 limit/skip 防止全量导出。
 * 【安全设计说明】校验只覆盖字符串键名与对象层级，不解析官方 command 的内部语义；调用方不得把用户输入直接作为操作符工厂入参。
 */
import { CloudBaseSdkError, isRecord } from '../../core'

const COLLECTION_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const DOC_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
const ORDER_FIELD_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)*$/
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
const MAX_FILTER_TOTAL_KEYS = 500
const MAX_FILTER_ARRAY_LENGTH = 1000

/** 过滤器整棵树的递归预算 */
interface FilterBudget {
    keys: number
}

/** 校验集合名：非空、不以 _ 开头、仅允许字母数字与 -_ */
export function validateCollectionName(name: string): void {
    if (typeof name !== 'string' || name.trim().length === 0) {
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
    if (typeof id !== 'string' || id.trim().length === 0) {
        throw new CloudBaseSdkError('DB_INVALID_DOC_ID', 'database', '文档 ID 不能为空')
    }
    if (id.includes('/') || id.includes('..') || id.includes('\\')) {
        throw new CloudBaseSdkError('DB_INVALID_DOC_ID', 'database', `文档 ID 包含非法字符: ${id}`)
    }
    if (!DOC_ID_PATTERN.test(id)) {
        throw new CloudBaseSdkError('DB_INVALID_DOC_ID', 'database', `无效的文档 ID: ${id}`)
    }
}

/** 校验查询过滤条件：危险操作符黑名单仅用于 where 查询路径 */
export function validateFilter(filter: Record<string, unknown>, depth = 0): void {
    if (!isRecord(filter)) {
        throw new CloudBaseSdkError('DB_INVALID_FILTER', 'database', '过滤器必须是对象')
    }
    validateTree(filter, depth, { keys: 0 }, true)
}

/**
 * 校验聚合阶段结构：只限制嵌套深度、键数与数组长度，不套用查询操作符黑名单。
 * 聚合表达式天然使用 $expr/$regex/$lookup 等键，黑名单会造成合法管道被拒。
 */
export function validateAggregateStructure(value: unknown): void {
    validateTree(value, 0, { keys: 0 }, false)
}

/** 递归检查任意层级的数组与对象，整棵树共享同一预算 */
function validateTree(value: unknown, depth: number, budget: FilterBudget, checkOperators: boolean): void {
    if (depth > MAX_FILTER_DEPTH) {
        throw new CloudBaseSdkError('DB_INVALID_FILTER', 'database', `过滤器嵌套深度超过上限 ${MAX_FILTER_DEPTH}`)
    }
    if (Array.isArray(value)) {
        if (value.length > MAX_FILTER_ARRAY_LENGTH) {
            throw new CloudBaseSdkError(
                'DB_INVALID_FILTER', 'database', `过滤器数组长度超过上限 ${MAX_FILTER_ARRAY_LENGTH}`,
            )
        }
        for (const item of value) validateTree(item, depth + 1, budget, checkOperators)
        return
    }
    if (!isRecord(value)) return
    const keys = Object.keys(value)
    budget.keys += keys.length
    if (budget.keys > MAX_FILTER_TOTAL_KEYS) {
        throw new CloudBaseSdkError('DB_INVALID_FILTER', 'database', `过滤器键总数超过上限 ${MAX_FILTER_TOTAL_KEYS}`)
    }
    if (keys.length > MAX_FILTER_KEYS) {
        throw new CloudBaseSdkError('DB_INVALID_FILTER', 'database', `过滤器单层键数超过上限 ${MAX_FILTER_KEYS}`)
    }
    for (const key of keys) {
        if (checkOperators && FORBIDDEN_OPERATORS.has(key.toLowerCase())) {
            throw new CloudBaseSdkError('DB_INVALID_FILTER', 'database', `禁止的查询操作符: ${key}`)
        }
        validateTree(value[key], depth + 1, budget, checkOperators)
    }
}

/** 判断是否为纯数据对象：官方 command 表达式带自定义原型，不参与保留字段递归 */
function isPlainDataObject(value: unknown): value is Record<string, unknown> {
    if (!isRecord(value)) return false
    const prototype: unknown = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
}

/**
 * 校验写入载荷：非空；禁止手写 _openid；更新/覆盖时禁止携带 _id。
 * @param data 待写入数据
 * @param options.allowId 是否允许 _id（add 场景项目约定用于判定主键冲突）
 * @throws CloudBaseSdkError 载荷非法时抛出 DB_INVALID_PAYLOAD / DB_OPENID_IMMUTABLE / DB_ID_IMMUTABLE
 */
export function validateWriteData(data: Record<string, unknown>, options?: { allowId?: boolean }): void {
    if (!isPlainDataObject(data) || Object.keys(data).length === 0) {
        throw new CloudBaseSdkError('DB_INVALID_PAYLOAD', 'database', '写入数据必须是非空纯数据对象')
    }
    assertNoReservedFields(data, options?.allowId === true, 0)
}

/** 递归检查写入载荷各层：_openid 全层禁止，_id 仅在顶层 add 场景允许 */
function assertNoReservedFields(data: Record<string, unknown>, allowTopLevelId: boolean, depth: number): void {
    if (depth > MAX_FILTER_DEPTH) {
        throw new CloudBaseSdkError('DB_INVALID_PAYLOAD', 'database', `写入数据嵌套深度超过上限 ${MAX_FILTER_DEPTH}`)
    }
    if ('_openid' in data) {
        throw new CloudBaseSdkError(
            'DB_OPENID_IMMUTABLE',
            'database',
            '写入数据不得包含 _openid：该字段由 SDK 按当前登录身份自动维护',
        )
    }
    if (!allowTopLevelId && '_id' in data) {
        throw new CloudBaseSdkError('DB_ID_IMMUTABLE', 'database', '写入数据不得包含 _id：主键请通过 doc(id) 指定')
    }
    for (const value of Object.values(data)) {
        if (Array.isArray(value)) {
            for (const item of value) {
                if (isPlainDataObject(item)) assertNoReservedFields(item, false, depth + 1)
            }
        } else if (isPlainDataObject(value)) {
            assertNoReservedFields(value, false, depth + 1)
        }
    }
}

/**
 * 校验字段投影：键名合法，值只能为布尔或 0/1。
 * @throws CloudBaseSdkError 投影非法时抛出 DB_INVALID_PROJECTION
 */
export function validateProjection(projection: Record<string, boolean | 0 | 1>): void {
    if (!isRecord(projection)) {
        throw new CloudBaseSdkError('DB_INVALID_PROJECTION', 'database', '字段投影必须是对象')
    }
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

/** 钳制 limit：undefined/非有限值回退 20，负数回退 0，上限 1000 且取整 */
export function sanitizeLimit(limit: number | undefined): number {
    if (limit === undefined || !Number.isFinite(limit)) return 20
    if (limit <= 0) return 0
    return Math.min(Math.floor(limit), MAX_QUERY_LIMIT)
}

/** 钳制 skip：undefined/非有限值/负数回退 0，上限 10000 且取整 */
export function sanitizeSkip(skip: number | undefined): number {
    if (skip === undefined || !Number.isFinite(skip) || skip < 0) return 0
    return Math.min(Math.floor(skip), MAX_QUERY_SKIP)
}

/** 校验排序字段名：字母开头，最多 64 字符 */
export function validateOrderBy(field: string): void {
    if (typeof field !== 'string' || field.length === 0 || field.length > 64) {
        throw new CloudBaseSdkError('DB_INVALID_ORDER_BY', 'database', '排序字段名无效')
    }
    if (!ORDER_FIELD_PATTERN.test(field)) {
        throw new CloudBaseSdkError('DB_INVALID_ORDER_BY', 'database', `无效的排序字段名: ${field}`)
    }
}
