/**
 * 运行环境判定：为通用内核与 Node 专用 PG 模块提供统一的生产模式标记。
 * 复用约定：所有需要区分生产/非生产行为的模块一律从本文件读取，禁止各自访问 process.env。
 * 关键约束：浏览器无 process 全局时返回 false；调用方可显式传参覆盖默认值。
 */

/** 安全读取生产环境标记：浏览器无 process 时返回 false */
export function isProductionEnv(): boolean {
    return typeof process !== 'undefined' && process.env?.NODE_ENV === 'production'
}
