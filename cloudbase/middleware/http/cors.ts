/**
 * 跨域来源白名单：只对显式列出的来源返回 CORS 响应头，禁止 `*` 与未声明来源。
 * 复用约定：来源列表由业务通过入口工厂的 corsOrigins 选项注入，中间件不读取环境变量；
 * 白名单为空时输出空头，等价于关闭跨域，不改变现有云函数的默认行为。
 * 关键约束：白名单含 `*` 时整项配置判为非法、不输出任何 CORS 头；来源值含控制字符或不是
 * http/https 绝对来源时同样拒绝，避免响应头注入与错误放行。
 */

/** Origin 头只接受 http/https 的绝对来源，不带路径、查询与片段 */
const ORIGIN_PATTERN = /^https?:\/\/[^\s/?#]+$/i

/**
 * 按白名单解析 CORS 响应头。
 * 命中返回 `Access-Control-Allow-Origin: <精确来源>` 与 `Vary: Origin`；
 * 未命中、来源非法或白名单含 `*` 时返回空对象。
 */
export function resolveCorsHeaders(
    origin: string | undefined,
    allowedOrigins: readonly string[],
): Readonly<Record<string, string>> {
    if (origin === undefined || origin.length === 0 || allowedOrigins.length === 0) {
        return {}
    }
    if (allowedOrigins.includes('*')) {
        return {}
    }
    if (!ORIGIN_PATTERN.test(origin) || !allowedOrigins.includes(origin)) {
        return {}
    }
    return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }
}
