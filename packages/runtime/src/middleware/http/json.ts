/**
 * JSON 请求体解析：解析前轻量预扫、递归形状校验与对象收窄。
 * 复用约定：解析失败统一抛 HttpInputError，由业务在错误归一阶段映射为 400；
 * 只依赖 middleware 的错误类型与 isRecord，不读取环境变量、不访问数据库。
 * 关键约束：预扫在字符串外统计括号深度与逗号数，避免超大宽对象先完整分配内存再被拒绝；
 * 形状校验的键数累加与递归深度须与预扫口径一致，否则同一请求会在两阶段得出不同结论。
 */
import { HttpInputError } from '../errors'
import { isRecord } from '../guards'

/** JSON 嵌套深度默认上限 */
export const DEFAULT_MAX_JSON_DEPTH = 8

/** JSON 键数量默认上限 */
export const DEFAULT_MAX_JSON_KEYS = 200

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
 * 递归校验 JSON 形状：返回错误描述，合法时返回 null。
 * 同时累计键总数并在超限时立即返回，避免宽对象把遍历成本放大到不可控。
 */
export function inspectJsonShape(value: unknown, depth: number, counter: ShapeCounter, limits: JsonShapeLimits = {}): string | null {
    return walk(value, depth, counter, limits, new WeakSet())
}

/** 递归遍历：ancestors 只容纳当前调用栈上的对象，兄弟节点复用同一对象不算循环 */
function walk(
    value: unknown,
    depth: number,
    counter: ShapeCounter,
    limits: JsonShapeLimits,
    ancestors: WeakSet<object>,
): string | null {
    const maxDepth = limits.maxDepth ?? DEFAULT_MAX_JSON_DEPTH
    const maxKeys = limits.maxKeys ?? DEFAULT_MAX_JSON_KEYS
    if (depth > maxDepth) {
        return `请求体嵌套层级超过 ${maxDepth} 层`
    }
    if (typeof value !== 'object' || value === null) {
        return null
    }
    if (ancestors.has(value)) return '请求体含循环引用'
    ancestors.add(value)
    try {
        if (Array.isArray(value)) {
            const limitError = accumulateKeys(counter, value.length, maxKeys)
            if (limitError !== null) return limitError
            for (const item of value) {
                const error = walk(item, depth + 1, counter, limits, ancestors)
                if (error !== null) return error
            }
            return null
        }
        const entries = Object.entries(value)
        const limitError = accumulateKeys(counter, entries.length, maxKeys)
        if (limitError !== null) return limitError
        for (const [, item] of entries) {
            const error = walk(item, depth + 1, counter, limits, ancestors)
            if (error !== null) return error
        }
        return null
    } finally {
        ancestors.delete(value)
    }
}

/**
 * 解析前轻量预扫：在字符串外统计括号深度与逗号数，超限提前拒绝。
 * 目的是避免超大宽对象先完整分配到内存再被 inspectJsonShape 拒绝。
 */
function preflightJsonShape(raw: string, limits: JsonShapeLimits): string | null {
    const maxDepth = limits.maxDepth ?? DEFAULT_MAX_JSON_DEPTH
    const maxKeys = limits.maxKeys ?? DEFAULT_MAX_JSON_KEYS
    let depth = 0
    let commas = 0
    let isInString = false
    let isEscaped = false
    for (const char of raw) {
        if (isInString) {
            if (isEscaped) {
                isEscaped = false
            } else if (char === '\\') {
                isEscaped = true
            } else if (char === '"') {
                isInString = false
            }
            continue
        }
        if (char === '"') {
            isInString = true
            continue
        }
        if (char === '{' || char === '[') {
            depth += 1
            if (depth > maxDepth + 1) return `请求体嵌套层级超过 ${maxDepth} 层`
            continue
        }
        if (char === '}' || char === ']') {
            depth = Math.max(0, depth - 1)
            continue
        }
        if (char === ',' && ++commas >= maxKeys) {
            return `请求体字段数超过 ${maxKeys} 个`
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
    const preflightError = preflightJsonShape(rawBody, limits)
    if (preflightError !== null) {
        throw new HttpInputError(preflightError)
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
