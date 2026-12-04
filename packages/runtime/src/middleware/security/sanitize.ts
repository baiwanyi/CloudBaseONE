/**
 * 日志文本脱敏：剔除换行与不可见控制字符，并按上限截断。
 * 复用约定：用户可控内容（设备名、备注、错误详情、客户端传回的标识）入日志前统一过本函数，
 * 避免通过换行伪造日志行或写入控制字符污染下游解析。
 * 关键约束：只做字符剔除与截断，不改写内容、不做关键词过滤；不得用于请求体原文——
 * 正文禁止落库属于数据保护红线，不能靠脱敏规避。
 */

/** 默认截断长度：日志字段只需足够定位，不需要完整内容 */
const DEFAULT_MAX_LENGTH = 200

/**
 * 脱敏文本：把 ASCII/C1 控制字符与 Unicode 行、段落分隔符替换为空格后去首尾空白，再按码点截断。
 * maxLength 必须为正整数，非法值按默认上限处理；按码点而非 UTF-16 码元截断，
 * 避免把代理对劈成半个字符（emoji 设备名会被切坏）。
 */
export function sanitizeText(value: string, maxLength = DEFAULT_MAX_LENGTH): string {
    let cleaned = ''
    for (const char of value) {
        const code = char.codePointAt(0) ?? 0
        const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029
        cleaned += isControl ? ' ' : char
    }
    const trimmed = cleaned.trim()
    const limit = Number.isSafeInteger(maxLength) && maxLength > 0 ? maxLength : DEFAULT_MAX_LENGTH
    const chars = Array.from(trimmed)
    return chars.length > limit ? chars.slice(0, limit).join('') : trimmed
}
