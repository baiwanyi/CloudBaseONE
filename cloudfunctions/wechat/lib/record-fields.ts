/**
 * 数据库文档字段读取：把 unknown 字段按预期类型归一为默认值。
 * 复用约定：账号、令牌与规则三个服务共用；请求体字段读取在 routes/fields.ts，语义不同不合并。
 * 关键约束：只做类型判定与默认值回落，不抛错、不做业务校验。
 */

/** 读取字符串字段：缺失或非字符串返回空串 */
export function readDocString(raw: Record<string, unknown>, key: string): string {
    const value = raw[key]
    return typeof value === 'string' ? value : ''
}

/** 读取有限数字字段：缺失或非法值回落到 fallback（默认 0） */
export function readDocNumber(raw: Record<string, unknown>, key: string, fallback = 0): number {
    const value = raw[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}
