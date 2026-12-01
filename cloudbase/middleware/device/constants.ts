/**
 * 设备鉴权域静态常量：集合名映射、令牌有效期、签名窗口阈值与授权默认项。
 * 复用约定：集合名通过语义键映射旧集合，调用方只见设备鉴权语义，不感知公众号命名；
 * 所有数值沿用现网行为，避免在抽离阶段改变鉴权语义。
 * 关键约束：本文件只放编译期常量，不持有进程内缓存、窗口计数器或运行时状态。
 */

/** 设备鉴权集合映射：值保持旧集合名以兼容现网数据 */
export const DEVICE_AUTH_COLLECTIONS = {
    clients: 'wx_clients',
    pairings: 'wx_pairings',
    sessions: 'wx_sessions',
    nonces: 'wx_nonces',
} as const

/** 新配对设备默认动作：公众号动作由调用方追加，设备鉴权本身不认识具体业务动作 */
export const DEFAULT_DEVICE_ACTIONS = ['cloudbase.*'] as const

/** 会话与配对有效期 */
export const SESSION_TTL_SECONDS = 7200
export const REFRESH_TTL_SECONDS = 2_592_000
export const PAIRING_TTL_MS = 10 * 60 * 1000
export const MAX_SESSIONS_PER_DEVICE = 3
export const TOUCH_INTERVAL_MS = 60_000

/** 签名校验与失败锁定 */
export const FAILURE_WINDOW_MS = 10 * 60 * 1000
export const LOCK_DURATION_MS = 15 * 60 * 1000
export const MAX_SIGNATURE_FAILURES = 5
export const MAX_FAILURE_ENTRIES = 10_000
export const NONCE_LENGTH = 32
export const SIGNATURE_LENGTH = 64
export const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
export const TIMESTAMP_PATTERN = /^\d{1,12}$/

/** 错误码对应的 HTTP 状态 */
export const STATUS_BY_CODE = {
    BAD_REQUEST: 400,
    AUTH_INVALID: 401,
    AUTH_REVOKED: 401,
    AUTH_FORBIDDEN: 403,
    RATE_LIMITED: 429,
    INTERNAL_ERROR: 500,
    CREDENTIAL_INVALID: 500,
    CONFIG_MISSING: 500,
} as const
