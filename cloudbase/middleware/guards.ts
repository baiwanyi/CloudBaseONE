/**
 * 中间件共享类型守卫：收窄未知值为普通对象。
 * 复用约定：解析层与入口工厂统一引用本守卫，避免各自重复定义导致语义漂移。
 * 关键约束：仅排除 null 与数组；数组判定由调用方按业务语义自行处理。
 */

/** 判断是否为普通对象（排除 null 与数组） */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}
