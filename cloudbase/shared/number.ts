/**
 * 数值输入判定：严格正整数的统一口径。
 * 复用约定：只做纯判定，不抛错也不回退——失败策略由调用方决定（配置探针回退默认值、
 * HTTP 参数解析抛 400），从而让「什么算合法」只有一处定义。
 * 关键约束：仅接受纯数字串，拒绝 12abc / 3.5 / 负数 / 1e3 等 Number.parseInt 的宽松截断形态；
 * 超出安全整数范围一律拒绝，避免游标或窗口秒数在下游计算中溢出。
 */

/** 判断字符串是否为严格正整数：纯数字串且在安全整数范围内 */
export function isStrictPositiveInt(raw: string): boolean {
    if (!/^\d+$/.test(raw)) return false
    const parsed = Number(raw)
    return Number.isSafeInteger(parsed) && parsed > 0
}
