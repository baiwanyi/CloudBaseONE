/**
 * 查询参数解析：分页 limit 与正整数游标。
 * 复用约定：只依赖 middleware 的 HttpInputError，解析失败由业务错误归一映射为 400；
 * 与事件归一、JSON 解析互不依赖，可独立演进与测试。
 * 关键约束：仅接受纯数字串，拒绝 12abc / 3.5 / 负数等 Number.parseInt 的宽松截断形态；
 * 超出安全整数范围一律拒绝，避免游标在数据库查询中溢出。
 */
import { isStrictPositiveInt } from '../../shared/number'
import { HttpInputError } from '../errors'

/** 严格解析正整数：判定口径复用 shared/number，非法值抛 HttpInputError */
function parseStrictPositiveInt(raw: string, label: string): number {
    if (!isStrictPositiveInt(raw)) {
        throw new HttpInputError(`${label} 须为正整数`)
    }
    return Number(raw)
}

/**
 * 解析分页 limit：缺省取 fallback，非法值抛 HttpInputError，超过 max 时截断。
 * label 只用于错误文案，默认 'limit'，便于同参数名复用到其它分页字段。
 */
export function parseLimitParam(raw: string | undefined, fallback: number, max: number, label = 'limit'): number {
    if (!isStrictPositiveInt(String(fallback)) || !isStrictPositiveInt(String(max)) || fallback > max) {
        throw new Error(`${label} 的 fallback 与 max 必须是正整数且 fallback <= max`)
    }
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
