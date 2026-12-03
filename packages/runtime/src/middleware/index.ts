/**
 * 云函数共享层汇总出口：HTTP 传输能力（入口工厂、请求解析、响应、守卫链、安全原语）与
 * 设备鉴权域（配对、会话、验签、授权）统一从这里取用。
 * 复用约定：业务函数按相对路径 import 顶层能力；设备鉴权域已迁至 `packages/wechat-auth`，
 * 本包只保留与业务无关的传输、安全与缓存原语，不读取任何环境变量。
 * 关键约束：本模块零第三方运行时依赖（仅 node:crypto / Buffer），不引用任何云函数目录；
 * 设备鉴权的实例级状态（失败计数、锁表）随函数实例隔离，不跨函数共享。
 */
export { type CompletionInput, createBaseScope, createHttpFunction, type HttpFunctionOptions, type ScopeSeed } from './app-factory'
export { type CacheRead, createTtlCache, type TtlCache, type TtlCacheOptions } from './cache/ttl-cache'
export { HttpInputError } from './errors'
export { isRecord } from './guards'
export { extractBearerToken, readUserAgent } from './http/auth-headers'
export { createBodySizeGuard } from './http/body-guard'
export { resolveCorsHeaders } from './http/cors'
export { normalizeIp, resolveClientIp } from './http/ip'
export { assertMethodAllowed } from './http/method'
export {
    DEFAULT_MAX_JSON_DEPTH,
    DEFAULT_MAX_JSON_KEYS,
    inspectJsonShape,
    type JsonShapeLimits,
    parseJsonObject,
} from './http/json'
export { parseLimitParam, parsePositiveIntParam } from './http/params'
export {
    buildCloudFunctionRequest,
    normalizeHeaders,
    normalizePath,
    normalizeQuery,
    readRawBody,
    type RequestBuildOptions,
    stripPathPrefix,
} from './http/request'
export { DEFAULT_SECURITY_HEADERS, renderResponse } from './http/response'
export type { CloudFunctionRequest, DispatchResult, HttpEvent, HttpResponse, RequestScopeBase } from './http/types'
export { type HttpGuard, runGuards } from './middleware-chain'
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
export {
    createIpGuard,
    createIpGuardHttpGuard,
    type IpFailureKind,
    type IpGuard,
    type IpGuardHttpGuardOptions,
    type IpGuardErrorFactory,
    type IpGuardOptions,
    type IpGuardReasons,
    type IpGuardThresholds,
    type IpListDescriptor,
    type IpListLevel,
    type IpListStore,
    type IpQueryOptions,
} from './security/ip-guard'
export {
    issueInternalTicket,
    verifyInternalTicket,
    type InternalTicket,
    type InternalTicketClaims,
    type InternalTicketOptions,
    type TicketVerification,
} from './security/internal-ticket'
export { createLockoutTable, type LockoutTable, type LockoutTableOptions } from './security/lockout'
export {
    createIdempotencyManager,
    type ClaimOutcome,
    type IdempotencyManager,
    type IdempotencyOptions,
    type IdempotencyStatus,
    type IdempotencyStore,
} from './security/idempotency'
export {
    createCircuitBreaker,
    type CircuitBreaker,
    type CircuitBreakerOptions,
    type CircuitFailureKind,
    type CircuitRecord,
    type CircuitStore,
} from './security/circuit-breaker'
export {
    createQuotaManager,
    type QuotaManager,
    type QuotaOptions,
    type QuotaStore,
    type QuotaTier,
} from './security/quota'
export { createRateLimiter, type RateLimiter, type RateLimiterOptions } from './security/rate-limiter'
export {
    createPersistentLogger,
    type EventLogInput,
    type LogEventType,
    type LogInput,
    type LogWriter,
    type PersistentLogRecord,
    type PersistentLogger,
    type PersistentLoggerOptions,
} from './security/persistent-logger'
export { sanitizeText } from './security/sanitize'
export { createWindowCounter, type WindowCounter, type WindowCounterOptions } from './security/window-counter'
