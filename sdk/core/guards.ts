/**
 * 通用类型守卫与安全读取：把底层 SDK 的未知返回收窄为稳定值。
 * 复用约定：所有模块统一复用本文件的守卫与字段读取函数，禁止各自重复定义。
 * 关键约束：读取失败一律返回 fallback，不抛异常；数组元素逐项收窄，不信任宽松声明。
 */

/** 判断是否为普通对象（排除数组与具有专用语义的内建对象） */
export function isRecord(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
    return !(value instanceof Date || value instanceof Map || value instanceof Set || value instanceof Promise)
}

/** 判断是否为函数，并收窄为可安全调用的未知参数函数 */
export function isFunction(value: unknown): value is (...args: unknown[]) => unknown {
    return typeof value === 'function'
}

/** 将未知值收窄为记录，失败返回空对象 */
export function toRecord(value: unknown): Record<string, unknown> {
    return isRecord(value) ? value : {}
}

/** 从未知值读取数值字段，缺失或非数值时返回 fallback */
export function readNumber(value: unknown, key: string, fallback: number | undefined = undefined): number | undefined {
    const record = isRecord(value) ? value : {}
    const raw = record[key]
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback
}

/** 从未知值读取字符串字段，缺失或非字符串时返回 fallback */
export function readString(value: unknown, key: string, fallback: string | undefined = undefined): string | undefined {
    const record = isRecord(value) ? value : {}
    const raw = record[key]
    return typeof raw === 'string' ? raw : fallback
}

/** 从未知值的 data 字段读取记录数组，逐项过滤非记录元素 */
export function readRecordArray(value: unknown): Array<Record<string, unknown>> {
    const record = isRecord(value) ? value : {}
    const data = record['data']
    return Array.isArray(data) ? data.filter(isRecord) : []
}

/** 从任意值的 data 字段读取记录数组（兼容响应直接为数组的形态） */
export function readDataArray(value: unknown): Array<Record<string, unknown>> {
    if (Array.isArray(value)) return value.filter(isRecord)
    return readRecordArray(value)
}
