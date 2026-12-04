/**
 * 设备鉴权域静态常量：令牌有效期、签名窗口阈值与授权默认项。
 * 复用约定：集合名由调用方按所属函数注入，本域不持有具体集合名；
 * 所有数值沿用现网行为，避免改变既有鉴权语义。
 * 关键约束：本文件只放编译期常量，不持有进程内缓存、窗口计数器或运行时状态。
 */
import type { DailyQuota } from './types'

/** 新配对设备默认动作：对外动作统一为斜杠形式，device.auth/* 自管理端点由准入闸门豁免 */
export const DEFAULT_DEVICE_ACTIONS = ['cloudbase/*'] as const

/** 设备自管理动作：验签豁免与路由声明共用同一份枚举 */
export const SELF_SERVICE_ACTIONS = {
    session: 'device.auth/session',
    refresh: 'device.auth/refresh',
    logout: 'device.auth/logout',
    devices: 'device.auth/devices',
    revokeDevice: 'device.auth/device/revoke',
} as const

/**
 * 日配额默认值：新配对设备按此额度落库，历史档案缺失字段时也按此补齐。
 * 语义上「未配置」等于「标准额度」而不是「禁止」，显式写 0 才表示该档位禁止调用。
 */
export const DEFAULT_DAILY_QUOTA: DailyQuota = { read: 5000, write: 300, upload: 100, publish: 5 }

/** 会话与配对有效期 */
export const SESSION_TTL_SECONDS = 7200
export const REFRESH_TTL_SECONDS = 2_592_000
export const PAIRING_TTL_MS = 10 * 60 * 1000
/** 轮换宽限期：旧 refreshToken 在此窗口内重复提交视为客户端未收到响应，不按泄露处理 */
export const REFRESH_GRACE_MS = 60 * 1000
export const MAX_SESSIONS_PER_DEVICE = 3
export const TOUCH_INTERVAL_MS = 60_000

/** 签名校验与失败锁定 */
export const FAILURE_WINDOW_MS = 10 * 60 * 1000
export const LOCK_DURATION_MS = 15 * 60 * 1000
export const MAX_SIGNATURE_FAILURES = 5
export const NONCE_LENGTH = 32
export const SIGNATURE_LENGTH = 64
/** 设备名长度上限：按清洗后的码点计 */
export const DEVICE_NAME_MAX_LENGTH = 40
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

/** 降级拦截的 HTTP 状态：与 STATUS_BY_CODE 同口径，避免调用方硬编码 */
export const DEGRADED_STATUS = 503
