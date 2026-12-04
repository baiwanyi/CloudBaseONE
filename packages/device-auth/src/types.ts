/**
 * 设备鉴权域公共类型：描述设备档案、会话、配对码与鉴权上下文，不包含具体业务语义。
 * 复用约定：集合结构沿用现有 `cb_*` 文档形状，错误形状对齐共享包络的 EnvelopeError，
 * 存储查询选项与缓存读取结果由调用方注入的存储适配器实现。
 * 关键约束：令牌与刷新令牌只在库内保存摘要，客户端档案只存密文；动作授权默认拒绝，
 * 裸 `*` 视为非法配置。
 */
import type { EnvelopeError } from '../../runtime/src/shared/envelope'

/** 设备鉴权错误码：与平台统一错误码保持同名子集 */
export type DeviceAuthErrorCode =
    | 'BAD_REQUEST'
    | 'AUTH_INVALID'
    | 'AUTH_REVOKED'
    | 'AUTH_FORBIDDEN'
    | 'RATE_LIMITED'
    | 'INTERNAL_ERROR'
    | 'CREDENTIAL_INVALID'
    | 'CONFIG_MISSING'

/** 设备鉴权错误来源分类 */
export type DeviceAuthErrorKind = 'input' | 'auth' | 'authz' | 'quota' | 'internal'

/** 设备鉴权错误载荷：形状与共享包络一致 */
export type DeviceAuthErrorPayload = EnvelopeError<DeviceAuthErrorCode>

/** 构造设备鉴权错误的入参 */
export interface DeviceAuthErrorInit {
    readonly code: DeviceAuthErrorCode
    readonly message?: string
    readonly status?: number
    readonly retryable?: boolean
    readonly retryAfterSeconds?: number
    readonly kind?: DeviceAuthErrorKind
}

/** 日配额四档 */
export interface DailyQuota {
    readonly read: number
    readonly write: number
    readonly upload: number
    readonly publish: number
}

/** 设备客户端档案 */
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

/** 会话记录：主键与 refreshHash 都只存摘要 */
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

/** 配对返回结果 */
export interface PairingResult {
    readonly clientId: string
    readonly clientSecret: string
    readonly accountHints: readonly string[]
}

/** 会话签发结果 */
export interface SessionGrant {
    readonly sessionToken: string
    readonly sessionExpiresIn: number
    readonly refreshToken: string
    readonly refreshExpiresIn: number
}

/** 设备列表项 */
export interface DeviceDescriptor {
    readonly clientId: string
    readonly deviceName: string
    readonly status: string
    readonly lastSeenAt: number | null
    readonly activeSessions: number
}

/** 带降级标记的读取结果 */
export interface CacheReadResult<T> {
    readonly record: T | null
    readonly isDegraded: boolean
}

/** 列表查询选项 */
export interface QueryOptions {
    readonly limit: number
    readonly skip?: number
    readonly orderByField?: string
    readonly orderDirection?: 'asc' | 'desc'
}

/** A 类签名请求入参 */
export interface SignatureRequestInput {
    readonly clientId: string
    readonly timestamp: string
    readonly nonce: string
    readonly signature: string
    readonly rawBody: string
    readonly clientIp: string | null
    /** 本次请求对应的动作，命中路由后由调用方传入，必填以杜绝绕过动作白名单 */
    readonly action: string
    /** 本次请求对应的账号，用于设备账号白名单校验 */
    readonly account: string | null
}

/** B 类会话请求入参 */
export interface SessionRequestInput {
    readonly sessionToken: string
    /** 本次请求对应的动作，必须由调用方显式传入 */
    readonly action: string
    readonly account: string | null
}

/** 鉴权结果 */
export interface AuthContext {
    readonly kind: 'signature' | 'session'
    readonly client: ClientRecord
    readonly session: SessionRecord | null
    readonly bodyDigest: string
    /** 档案读取降级：使用过期缓存回源失败，写操作必须经 assertNotDegraded 拦截 */
    readonly isDegraded: boolean
}

/** 会话鉴权结果 */
export interface SessionAuthContext extends AuthContext {
    readonly kind: 'session'
    readonly session: SessionRecord
}

/** 设备鉴权集合名：由调用方按所属函数注入，共享域不持有具体集合名 */
export interface DeviceAuthCollections {
    readonly clients: string
    readonly pairings: string
    readonly sessions: string
    readonly nonces: string
}

/** 失败锁定状态：锁定截止时间与当前窗口内的失败计数 */
export interface LockoutState {
    /** 锁定截止时间：未锁定为 null */
    readonly lockedUntil: number | null
    /** 当前窗口内的失败计数：窗口已过期时为 0 */
    readonly failCount: number
}

/** 失败锁定存储适配器：由调用方注入，使锁定状态跨实例共享 */
export interface LockoutStore {
    readonly get: (id: string) => Promise<Record<string, unknown> | null>
    readonly insert: (id: string, value: Record<string, unknown>) => Promise<boolean>
    /** 条件自增：仅当 field < limit 时自增，返回 1 表示自增成功 */
    readonly incWhereLessThan: (id: string, field: string, delta: number, limit: number) => Promise<number>
    /** 条件更新：仅当 field < value 时写入 patch */
    readonly updateWhereLt: (id: string, field: string, value: number, patch: Record<string, unknown>) => Promise<number>
    readonly update: (id: string, patch: Record<string, unknown>) => Promise<number>
    readonly remove: (id: string) => Promise<number>
}

/** 设备鉴权运行时配置：由调用方从自身 lib/config.ts 注入 */
export interface DeviceAuthConfig {
    readonly masterKeys: readonly Buffer[]
    readonly signatureWindowSeconds: number
    readonly collections: DeviceAuthCollections
    /** 失败锁定存储：必填，锁定状态必须跨实例共享，不得退化为实例内存 */
    readonly lockoutStore: LockoutStore
    readonly defaultActions?: readonly string[]
    readonly listAccountHints?: (group: string) => Promise<readonly string[]>
}

/** 存储适配器：调用方把已有数据库访问能力注入设备鉴权域 */
export interface DeviceAuthStore {
    readonly getDoc: (collection: string, id: string) => Promise<Record<string, unknown> | null>
    readonly queryDocs: (collection: string, condition: Record<string, unknown>, options: QueryOptions) => Promise<Record<string, unknown>[]>
    /** 按条件统计文档数：设备列表用它统计活跃会话，避免拉全量再求长度 */
    readonly countDocs: (collection: string, condition: Record<string, unknown>) => Promise<number>
    /** 按字段分组统计：设备列表一次聚合得到各设备活跃会话数，避免逐台查询 */
    readonly countGroupedDocs: (
        collection: string,
        condition: Record<string, unknown>,
        field: string,
    ) => Promise<Record<string, number>>
    /** 原子数组追加：仅当文档当前数组值等于 expected 时追加，返回 1 表示成功 */
    readonly appendWhereArray: (collection: string, id: string, field: string, expected: readonly unknown[], values: readonly unknown[]) => Promise<number>
    /** 条件更新：仅当 id 对应文档的 field > value 且满足 extra 时写入 patch，返回 1 表示成功 */
    readonly updateWhereGt: (collection: string, id: string, field: string, value: number, patch: Record<string, unknown>, extra?: Record<string, unknown>) => Promise<number>
    readonly setDoc: (collection: string, id: string, data: Record<string, unknown>) => Promise<void>
    readonly insertDoc: (collection: string, id: string, data: Record<string, unknown>) => Promise<boolean>
    readonly updateDoc: (collection: string, id: string, patch: Record<string, unknown>) => Promise<number>
    readonly updateWhere: (collection: string, condition: Record<string, unknown>, patch: Record<string, unknown>) => Promise<number>
    /** 读取设备档案：调用方实现可带 60 秒缓存，回源失败时以 isDegraded=true 返回过期缓存 */
    readonly getClient: (clientId: string) => Promise<CacheReadResult<ClientRecord>>
    readonly invalidateClientCache: (clientId: string) => void
}
