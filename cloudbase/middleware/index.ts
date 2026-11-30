/**
 * 云函数中间件汇总出口：入口工厂、请求解析、统一响应、来源 IP、守卫链、路由表与安全原语。
 * 复用约定：新增云函数只需 `import { createHttpFunction } from '<相对路径>/middleware'`，
 * 把业务作用域、守卫与分发入口注入工厂；密码学原语、TTL 缓存、窗口计数、副作用安全执行、
 * 日志脱敏、认证头解析与方法校验统一从这里取用，业务函数不得再各自实现一份。
 * 关键约束：本模块零第三方依赖（仅 node:crypto / Buffer），不得反向 import 任何云函数的
 * lib 或 types——一旦反向依赖，中间件就会把某个函数的业务代码带进其它函数的部署包；
 * 本模块也不读取 process.env，配置一律由业务注入。
 */
export { type CompletionInput, createHttpFunction, type HttpFunctionOptions, type ScopeSeed } from './app-factory'
export { type CacheRead, createTtlCache, type TtlCache, type TtlCacheOptions } from './cache/ttl-cache'
export { HttpInputError } from './errors'
export { isRecord } from './guards'
export { extractBearerToken, readUserAgent } from './http/auth-headers'
export { createBodySizeGuard } from './http/body-guard'
export { resolveCorsHeaders } from './http/cors'
export { normalizeIp, resolveClientIp } from './http/ip'
export { assertMethodAllowed } from './http/method'
export {
    buildCloudFunctionRequest,
    DEFAULT_MAX_JSON_DEPTH,
    DEFAULT_MAX_JSON_KEYS,
    inspectJsonShape,
    type JsonShapeLimits,
    normalizeHeaders,
    normalizePath,
    normalizeQuery,
    parseJsonObject,
    parseLimitParam,
    parsePositiveIntParam,
    readRawBody,
    type RequestBuildOptions,
    stripPathPrefix,
} from './http/request'
export { DEFAULT_SECURITY_HEADERS, renderResponse } from './http/response'
export type { CloudFunctionRequest, DispatchResult, HttpEvent, HttpResponse, RequestScopeBase } from './http/types'
export { type HttpGuard, runGuards } from './middleware-chain'
export { createRouter, type RouteDefinition, type RouteHandler, type RouteMatch, type Router } from './router'
export { runSideEffectDetached, runSideEffectSafely } from './security/fail-safe'
export {
    canonicalJson,
    createRequestId,
    createToken,
    digestPrefix,
    hmacSha256Hex,
    isEqualDigest,
    randomHex,
    sha256Hex,
} from './security/crypto'
export { sanitizeText } from './security/sanitize'
export { createWindowCounter, type WindowCounter, type WindowCounterOptions } from './security/window-counter'
