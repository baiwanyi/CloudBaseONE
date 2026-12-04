/**
 * 跨域来源白名单：只对显式列出的来源返回 CORS 响应头，禁止 `*` 与未声明来源。
 * 复用约定：来源列表由业务通过入口工厂的 corsOrigins 选项注入，中间件不读取环境变量；
 * 白名单为空时输出空头，等价于关闭跨域，不改变现有云函数的默认行为。
 * 关键约束：白名单含 `*` 时整项配置判为非法，数组形态由入口工厂在构造期直接抛错；
 * 来源值含控制字符或不是 http/https 绝对来源时同样拒绝，避免响应头注入与错误放行；
 * 预检只回显浏览器声明的方法与头，回显值须通过 token 校验，避免把客户端文本拼进响应头。
 */

/** Origin 头只接受 http/https 的绝对来源，不带路径、查询与片段 */
const ORIGIN_PATTERN = /^https?:\/\/[^\s/?#]+$/i

/** 来源归一：scheme 与 host 均转小写，避免配置大小写与浏览器发送形态不一致导致静默失配 */
function normalizeOrigin(origin: string): string {
    return origin.toLowerCase()
}

/** 预检结果缓存时长：浏览器在该时间内不再重复发起 OPTIONS */
const PREFLIGHT_MAX_AGE_SECONDS = 600

/** 可回显的请求方法或请求头列表：只允许 token 字符、逗号与空格 */
const ECHO_PATTERN = /^[A-Za-z0-9\-_.*, ]+$/

/** 需要向跨域脚本暴露的响应头：非安全头默认不可读，重试等待时间必须显式暴露 */
const EXPOSED_HEADERS = 'Retry-After'

/**
 * 校验来源白名单：`*` 与非法来源一律拒绝。
 * 配置错误必须在构造期暴露，而不是在运行时静默不输出 CORS 头——后者会让前端表现为
 * 「跨域莫名其妙全挂」，排查成本极高。
 */
export function assertCorsOrigins(origins: readonly string[]): void {
    for (const origin of origins) {
        if (origin === '*') {
            throw new Error('corsOrigins 不允许 *：跨域来源必须逐项列出')
        }
        if (!ORIGIN_PATTERN.test(origin)) {
            throw new Error(`corsOrigins 含非法来源：${origin}`)
        }
    }
}

/**
 * 按白名单解析 CORS 响应头。
 * 命中返回 `Access-Control-Allow-Origin: <精确来源>`、`Vary: Origin` 与暴露头；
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
    const normalized = normalizeOrigin(origin)
    if (!ORIGIN_PATTERN.test(normalized) || !allowedOrigins.some((item) => normalizeOrigin(item) === normalized)) {
        return {}
    }
    return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Expose-Headers': EXPOSED_HEADERS,
        Vary: 'Origin',
    }
}

/**
 * 解析预检响应头：来源命中白名单时才回写 Allow-* 头，未命中返回空对象（浏览器按失败处理）。
 * 方法与头列表回显浏览器的请求声明而不臆测端点能力，回显值不合法时整项丢弃。
 */
export function resolvePreflightHeaders(
    origin: string | undefined,
    allowedOrigins: readonly string[],
    requestMethod: string | undefined,
    requestHeaders: string | undefined,
): Readonly<Record<string, string>> {
    const corsHeaders = resolveCorsHeaders(origin, allowedOrigins)
    if (corsHeaders['Access-Control-Allow-Origin'] === undefined) {
        return {}
    }
    const headers: Record<string, string> = {
        ...corsHeaders,
        'Access-Control-Max-Age': String(PREFLIGHT_MAX_AGE_SECONDS),
    }
    if (requestMethod !== undefined && ECHO_PATTERN.test(requestMethod)) {
        const methods = requestMethod.split(',').map((item) => item.trim().toUpperCase())
        const knownMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
        if (methods.every((method) => knownMethods.has(method))) {
            headers['Access-Control-Allow-Methods'] = [...new Set(methods)].join(', ')
        }
    }
    if (requestHeaders !== undefined && ECHO_PATTERN.test(requestHeaders)) {
        headers['Access-Control-Allow-Headers'] = requestHeaders
    }
    return headers
}
