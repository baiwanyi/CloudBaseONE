/**
 * 通用列表响应归一化：从未知响应中提取记录数组与数值元信息。
 * 复用约定：数据模型与 MySQL 等返回列表的能力统一复用本函数，避免各自重复实现。
 * 关键约束：数组元素逐项收窄为记录；仅透传声明的数值字段且必须为正整数语义外的有限数。
 */
import { readDataArray, readNumber } from './guards'

/**
 * 归一化分页列表结果。
 * @param result 未知响应
 * @param numericKeys 需要透传的数值字段名（如 total、count）
 * @returns 含 data 数组与可选数值字段的普通对象
 */
export function toPaginatedList<T extends { data: Array<Record<string, unknown>> }>(
    result: unknown,
    numericKeys: readonly string[] = [],
): T {
    const output: Record<string, unknown> = { data: readDataArray(result) }
    for (const key of numericKeys) {
        const value = readNumber(result, key)
        if (typeof value === 'number' && Number.isFinite(value)) {
            output[key] = value
        }
    }
    return output as T
}
