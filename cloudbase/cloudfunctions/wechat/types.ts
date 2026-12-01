/**
 * 平台共享类型层：请求与响应包络、集合记录形状、日志事件与各模块边界 DTO 的统一声明。
 * 复用约定：只声明类型与字面量联合，零运行时代码；动作名的字面量联合由 actions.ts 依据动作表导出；
 * HTTP 事件与响应形状直接复用 cloudbase/middleware，不在本文件重复声明。
 * 关键约束：本文件会被编译进产物，禁止 import 任何 lib 模块——依赖运行时值的类型（动作名、
 * SDK 句柄、入口可变作用域）留在各自模块，只有纯类型与字面量联合才上收到本文件；
 * 对外响应包络已上收到 cloudbase/shared，本文件只做业务错误码的参数化。
 */
import type { Envelope, EnvelopeError, EnvelopeMeta } from '../../shared/envelope'

/** 单条转发规则：不可变，表内即白名单 */
export interface ActionRule {
    /** 上游相对路径，唯一来源 */
    readonly path: string
    readonly method: 'GET' | 'POST'
    /** token：注入 access_token；none：跳过（showqrcode） */
    readonly auth: 'token' | 'none'
    /** 决定是否允许自动重试 */
    readonly idempotent: boolean
    /** 允许从客户端透传的 query 键白名单 */
    readonly query: readonly string[]
    /** default（8s）或 upload（45s） */
    readonly timeout: 'default' | 'upload'
    /** 上游可能返回二进制（仅作提示；实际以响应 Content-Type 判定） */
    readonly binary: boolean
    /** multipart 上传 */
    readonly upload: boolean
    /** 参与写入配额与更严限流 */
    readonly write: boolean
    /** 非幂等动作回放时保留的业务标识字段；幂等动作为空数组 */
    readonly replayFields: readonly string[]
}

/** 客户端上传载荷：二进制不走 body，单独用 file 字段 */
export interface UploadPayload {
    readonly name: string
    readonly mime: string
    readonly dataBase64: string
}

/** 平台业务请求：account / action / query / body / file 五字段契约 */
export interface ProxyRequest {
    readonly account: string
    readonly action: string
    readonly query: Record<string, string>
    readonly body: Record<string, unknown> | null
    readonly file: UploadPayload | null
}

/** 统一响应的 meta 子结构：直接复用共享包络定义，字段不再本地重声明 */
export type ProxyResponseMeta = EnvelopeMeta

/** 平台错误码枚举：与文档 5.1.4 的 HTTP 状态映射一一对应 */
export type ErrorCode =
    | 'BAD_REQUEST'
    | 'IDEMPOTENCY_KEY_REQUIRED'
    | 'AUTH_INVALID'
    | 'AUTH_REVOKED'
    | 'AUTH_FORBIDDEN'
    | 'IP_BLOCKED'
    | 'ACTION_UNKNOWN'
    | 'NOT_FOUND'
    | 'METHOD_NOT_ALLOWED'
    | 'IDEMPOTENT_INFLIGHT'
    | 'PAYLOAD_TOO_LARGE'
    | 'RATE_LIMITED'
    | 'INTERNAL_ERROR'
    | 'CREDENTIAL_INVALID'
    | 'CONFIG_MISSING'
    | 'UPSTREAM_UNAVAILABLE'
    | 'CIRCUIT_OPEN'
    | 'TOKEN_REFRESH_BUSY'

/** 统一响应的 error 子结构：错误码取本函数的 ErrorCode 联合，形状由共享层约束 */
export type ProxyErrorPayload = EnvelopeError<ErrorCode>

/** 统一响应包络：六字段恒定存在，不允许缺省 */
export type ProxyResponse = Envelope<Record<string, unknown> | null, ErrorCode>

/** 日配额四档 */
export interface DailyQuota {
    readonly read: number
    readonly write: number
    readonly upload: number
    readonly publish: number
}

/** 配额档位名：与 DailyQuota 的键一致 */
export type QuotaTier = keyof DailyQuota

/** 设备客户端档案（wx_clients） */
export interface ClientRecord {
    readonly _id: string
    readonly deviceId: string
    readonly group: string
    readonly role: 'owner' | 'member'
    readonly deviceName: string
    readonly status: 'active' | 'disabled'
    readonly secretCipher: string
    readonly secretCipherNext: string | null
    readonly actions: readonly string[]
    readonly accounts: readonly string[]
    readonly qps: number
    readonly burst: number
    readonly dailyQuota: DailyQuota
    readonly createdAt: number
    readonly lastSeenAt: number | null
}

/** 配对码（wx_pairings）：库内只有摘要 */
export interface PairingRecord {
    readonly _id: string
    readonly group: string
    readonly used: boolean
    readonly usedByClientId: string | null
    readonly expiresAt: number
    readonly createdAt: number
}

/** 会话（wx_sessions）：主键与 refreshHash 都只存摘要 */
export interface SessionRecord {
    readonly _id: string
    readonly clientId: string
    readonly deviceId: string
    readonly status: 'active' | 'revoked'
    readonly refreshHash: string
    readonly expiresAt: number
    readonly refreshExpiresAt: number
    readonly lastSeenAt: number
    readonly ua: string
    readonly createdAt: number
}

/** 公众号账号（wx_accounts）：主键为 AppID（账号别名即 AppID），值为 appid + 密文 */
export interface AccountRecord {
    readonly _id: string
    readonly appid: string
    readonly secretCipher: string
    readonly verified: boolean
    readonly status: 'active' | 'disabled'
    readonly note: string
    readonly createdAt: number
}

/**
 * 账号资料（wx_account_profiles）：客户端上报的账号信息快照，主键为账号别名。
 * 关键约束：只存业务元数据，不含任何密钥——secretCipher 始终留在 wx_accounts，
 * 同步接口不得写入或回传密钥字段。
 */
export interface AccountProfileRecord {
    readonly _id: string
    readonly displayName: string
    readonly accountType: string
    readonly verified: boolean
    readonly defaultAuthor: string
    readonly remark: string
    /** 客户端侧账号状态：会话有效性与同步状态分开维护，此处只做镜像 */
    readonly accountStatus: string
    /** 平台回写的可用动作范围：客户端授权与动作表的交集 */
    readonly actionScope: readonly string[]
    /** 最近一次上报该资料的设备 */
    readonly clientId: string
    readonly syncedAt: number
}

/** access_token（wx_tokens）：version 供抢刷新权 CAS */
export interface TokenRecord {
    readonly _id: string
    readonly accessToken: string
    readonly expiresAt: number
    readonly version: number
    readonly refreshTokenAt: number | null
    readonly refreshedBy: string | null
    readonly updatedAt: number
}

/** 幂等记录三状态（wx_idempotency）：result 只保留 replayFields */
export interface IdempotencyRecord {
    readonly _id: string
    readonly clientId: string
    readonly action: string
    readonly status: 'pending' | 'done' | 'failed'
    readonly result: Record<string, unknown> | null
    readonly errorCode: ErrorCode | null
    readonly createdAt: number
    readonly completedAt: number | null
    readonly expireAt: number
}

/** 熔断状态（wx_circuits）：落库保证跨实例一致 */
export interface CircuitRecord {
    readonly _id: string
    readonly state: 'open' | 'probing'
    readonly until: number
    readonly failures: number
    readonly openedAt: number
    readonly updatedAt: number
}

/** IP 名单（wx_ip_guard）：_id 为 sha256('ip:v1:' + 规范化 IP) */
export interface IpGuardRecord {
    readonly _id: string
    readonly level: 'allow' | 'block'
    readonly strikeCount: number
    readonly blockedUntil: number | null
    readonly reason: string
    readonly firstSeenAt: number
    readonly lastSeenAt: number
    readonly expireAt: number | null
}

/** 日志事件类型：请求 / 审计 / 告警 */
export type LogEventType = 'request' | 'audit' | 'alert'

/** 请求日志（wx_request_logs）：只记元数据，不记正文与令牌 */
export interface LogRecord {
    readonly _id: string
    readonly requestId: string
    readonly eventType: LogEventType
    readonly clientId: string | null
    readonly account: string | null
    readonly action: string | null
    readonly ok: boolean
    readonly errcode: number | null
    readonly errorCode: ErrorCode | null
    readonly httpStatus: number
    readonly durationMs: number
    readonly attempts: number
    readonly tokenRefreshed: boolean
    readonly bodyBytes: number
    readonly bodyDigest: string
    /** 来源 IP 原文：安全排查需要用它配合哈希名单定位（名单本身只存摘要） */
    readonly clientIp: string | null
    readonly actionMismatch: boolean
    readonly detail: string | null
    readonly createdAt: number
    readonly expireAt: number
}

/** 鉴权结果：A 类签名请求无会话，B 类会话请求有 */
export interface AuthContext {
    readonly kind: 'signature' | 'session'
    readonly client: ClientRecord
    readonly session: SessionRecord | null
    readonly bodyDigest: string
    /** 授权列表含裸 `*`：请求按未授权处理，入口另记一条告警 */
    readonly isConfigIllegal: boolean
    /** 数据库回源失败、走了过期缓存：入口据此跳过配额自增并拒绝非幂等写动作 */
    readonly isDegraded: boolean
}

/**
 * B 类会话鉴权结果：kind 与会话字段同时收窄为非空。
 * 入口据此直接使用 `session`，无需再判 null——「会话鉴权通过但没有会话」不是可达状态。
 */
export interface SessionAuthContext extends AuthContext {
    readonly kind: 'session'
    readonly session: SessionRecord
}

/** 上游调用结果：delivery 是重试判定的唯一依据 */
export interface UpstreamResult {
    readonly ok: boolean
    readonly status: number
    readonly errcode: number | null
    readonly delivery: DeliveryState
    readonly contentType: string
    readonly data: Record<string, unknown> | null
    readonly binaryBase64: string | null
}

/** 送达判定三态：非幂等动作只在 notDelivered 时允许重试 */
export type DeliveryState = 'notDelivered' | 'delivered' | 'uncertain'

/** 错误来源分类：决定日志聚合维度与客户端提示层级 */
export type ErrorKind =
    | 'input'
    | 'auth'
    | 'authz'
    | 'routing'
    | 'quota'
    | 'idempotency'
    | 'circuit'
    | 'network'
    | 'upstream'
    | 'internal'

/** 错误分类结果：forward 层据此决定是否重试与是否先刷新 Token */
export interface ErrorClassification {
    readonly retryable: boolean
    readonly refreshToken: boolean
    readonly kind: ErrorKind
    readonly retryAfterSeconds?: number
}

/** 构造 ProxyError 的入参 */
export interface ProxyErrorInit {
    readonly code: ErrorCode
    readonly message?: string
    readonly errcode?: number | null
    readonly status?: number
    readonly retryable?: boolean
    readonly retryAfterSeconds?: number
    readonly kind?: ErrorKind
}

/** 冻结后的运行时配置 */
export interface ProxyConfig {
    /** 环境 ID：云函数侧为 null（SDK 自动识别当前环境），仅运维模式必填 */
    readonly envId: string | null
    /** 地域：Web 函数（长驻进程）内 SDK 无法推断，需显式传入；未配置时为 null */
    readonly region: string | null
    /** CloudBase 服务端 API Key（service_role）：云函数内唯一可用的数据库凭据来源 */
    readonly apiKey: string | null
    /** 解密密钥序列：当前密钥在前，下一个密钥在后 */
    readonly masterKeys: readonly Buffer[]
    readonly signatureWindowSeconds: number
    readonly timeoutMs: number
    readonly wechatUploadTimeoutMs: number
    readonly maxBodyBytes: number
    readonly wechatMaxMediaBytes: number
    readonly wechatTokenEarlyRefreshSeconds: number
    readonly wechatTokenMode: 'standard' | 'stable'
    readonly refreshLockTimeoutMs: number
    readonly logRetentionDays: number
    readonly maxAttempts: number
    readonly wechatApiOrigin: string
    /** 跨域来源白名单：逗号分隔的精确来源，空数组表示关闭 CORS */
    readonly corsOrigins: readonly string[]
    /** 来源 IP 字段名覆盖项；null 表示按内建候选字段探测（T-38） */
    readonly clientIpField: string | null
    /** 运维脚本模式下的腾讯云密钥：仅在 CLOUDBASE_OPS_MODE=1 时读取，云函数内恒为 null */
    readonly opsSecretId: string | null
    readonly opsSecretKey: string | null
    readonly opsSessionToken: string | null
}

/** 带降级标记的读取结果：isDegraded 为 true 表示走了过期缓存，需拒绝写动作 */
export interface CacheReadResult<T> {
    readonly record: T | null
    readonly isDegraded: boolean
}

/** 列表查询选项：分页与排序 */
export interface QueryOptions {
    readonly limit: number
    readonly skip?: number
    readonly orderByField?: string
    readonly orderDirection?: 'asc' | 'desc'
    /** 只取指定字段小于给定值的记录；用于游标分页，避免一次取回全部后内存切片 */
    readonly lessThan?: { readonly field: string; readonly value: number }
}

/** A 类签名请求的入参：请求头已由接入层解析 */
export interface SignatureRequestInput {
    readonly clientId: string
    readonly timestamp: string
    readonly nonce: string
    readonly signature: string
    readonly rawBody: string
    readonly clientIp: string | null
}

/** B 类会话请求的入参 */
export interface SessionRequestInput {
    readonly sessionToken: string
    readonly action: string | null
    readonly account: string | null
}

/** 配对成功的结果 */
export interface PairingResult {
    readonly clientId: string
    readonly clientSecret: string
    readonly accountHints: readonly string[]
}

/** 会话签发的凭据包 */
export interface SessionGrant {
    readonly sessionToken: string
    readonly sessionExpiresIn: number
    readonly refreshToken: string
    readonly refreshExpiresIn: number
}

/** 设备列表的一行 */
export interface DeviceDescriptor {
    readonly clientId: string
    readonly deviceName: string
    readonly status: string
    readonly lastSeenAt: number | null
    readonly activeSessions: number
}

/** 进程内 Token 缓存 */
export interface CachedToken {
    readonly accessToken: string
    readonly expiresAt: number
}

/** 换取结果 */
export interface TokenGrant {
    readonly accessToken: string
    readonly expiresIn: number
}

/** 令牌桶状态 */
export interface BucketState {
    tokens: number
    lastRefillAt: number
}

/** 幂等占位的判定结果 */
export interface IdempotencyOutcome {
    readonly kind: 'execute' | 'replay' | 'conflict'
    readonly recordId: string
    readonly replayData: Record<string, unknown> | null
    readonly retryAfterSeconds: number
}

/** 一次转发的完整结果 */
export interface ForwardOutcome {
    readonly result: UpstreamResult
    readonly attempts: number
    readonly tokenRefreshed: boolean
}

/** 失败类型：决定套用哪一档 IP 阈值 */
export type AuthFailureKind = 'signature' | 'pairing'

/** 名单列表的一行：只回哈希前缀，不回明文 */
export interface NameEntryDescriptor {
    readonly hashPrefix: string
    readonly level: 'allow' | 'block'
    readonly reason: string
    readonly blockedUntil: number | null
    readonly lastSeenAt: number
    readonly strikeCount: number
}

/** 请求日志入参：除主键与过期时间外的全部字段 */
export type RequestLogInput = Omit<LogRecord, '_id' | 'expireAt'>

/** 审计与告警事件的入参 */
export interface EventLogInput {
    readonly eventType: Extract<LogEventType, 'audit' | 'alert'>
    readonly requestId: string
    readonly clientId: string | null
    readonly account: string | null
    readonly action: string | null
    readonly clientIp: string | null
    readonly detail: string
}

/** 动作自省条目：/v1/actions 的返回结构 */
export interface ActionDescriptor {
    readonly name: string
    readonly path: string
    readonly method: 'GET' | 'POST'
    /** 参数位置：query 键白名单 + body / file 标记 */
    readonly params: readonly string[]
    readonly idempotent: boolean
    readonly write: boolean
    readonly upload: boolean
}

/** HTTP 事件与响应形状由中间件声明，此处重导出以保持既有引用路径与测试入口不变 */
export type { HttpEvent, HttpResponse } from '../../middleware'
