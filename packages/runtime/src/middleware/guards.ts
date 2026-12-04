/**
 * 中间件共享类型守卫：收窄未知值为非 null、非数组的对象。
 * 复用约定：解析层与入口工厂统一引用本守卫，避免各自重复定义导致语义漂移。
 * 关键约束：仅排除 null 与数组；Date/Map/类实例均可通过，调用方不得据此认定是纯 JSON 对象。
 */

/** 判断是否为非 null、非数组的对象 */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}
