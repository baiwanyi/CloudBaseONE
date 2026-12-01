/**
 * 平台静态常量层：集合名称、配置默认值、各模块的阈值、时长、正则与静态映射的唯一来源。
 * 复用约定：各业务模块从本文件导入所需常量，不再在模块内重复定义；常量按所属领域分组，
 * 仅依赖 types.ts 的类型（编译期擦除），不 import 任何业务 lib，故可被任意模块安全引用。
 * 关键约束：本文件只放编译期静态值——进程内缓存、窗口计数器、实例标识等运行时可变状态
 * 必须留在所属模块内；`MS_PER_DAY` 等跨模块共用值只在此定义一处，避免口径漂移。
 */
import type { ErrorCode } from '../types'

/** 集合名常量：`wx_` 前缀、复数，与文档 5.4 一致 */
export const COLLECTIONS = {
    clients: 'wx_clients',
    pairings: 'wx_pairings',
    sessions: 'wx_sessions',
    accounts: 'wx_accounts',
    accountProfiles: 'wx_account_profiles',
    tokens: 'wx_tokens',
    nonces: 'wx_nonces',
    idempotency: 'wx_idempotency',
    quota: 'wx_quota',
    ipGuard: 'wx_ip_guard',
    circuits: 'wx_circuits',
    logs: 'wx_request_logs',
} as const

/** 一天毫秒数：配额切分与日志 TTL 共用 */
export const MS_PER_DAY = 86_400_000

/** 配置默认值 */
export const DEFAULT_TIMEOUT_MS = 8000
export const DEFAULT_UPLOAD_TIMEOUT_MS = 45000
/** 整个请求体上限（5.5 MiB）；须低于网关实测上限 */
export const DEFAULT_MAX_BODY_BYTES = 5767168
/** 微信素材文件上限（4 MiB） */
export const DEFAULT_WECHAT_MAX_MEDIA_BYTES = 4194304
export const DEFAULT_SIGNATURE_WINDOW_SECONDS = 300
export const DEFAULT_WECHAT_TOKEN_EARLY_REFRESH_SECONDS = 300
export const DEFAULT_REFRESH_LOCK_TIMEOUT_MS = 15000
export const DEFAULT_LOG_RETENTION_DAYS = 30
export const DEFAULT_MAX_ATTEMPTS = 3
export const DEFAULT_WECHAT_API_ORIGIN = 'https://api.weixin.qq.com'
/** 本地回环白名单：仅供集成测试的 mock 上游使用，不接受任意 http 主机 */
export const LOCAL_MOCK_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/

/** 密码学：密文版本前缀（算法升级时新增 v2，解密按前缀分支） */
export const CIPHER_VERSION = 'v1'
/** GCM 的 IV 长度（96 位，NIST 推荐值） */
export const IV_BYTE_LENGTH = 12
/** 主密钥字节长度：AES-256 要求 32 字节 */
export const MASTER_KEY_BYTE_LENGTH = 32

/** 会话与配对 */
export const SESSION_TTL_SECONDS = 7200
export const REFRESH_TTL_SECONDS = 2_592_000
export const MAX_SESSIONS_PER_DEVICE = 3
export const PAIRING_TTL_MS = 10 * 60 * 1000
export const TOUCH_INTERVAL_MS = 60_000

/** 熔断与降级 */
export const CIRCUIT_CACHE_TTL_MS = 30_000
export const IP_BLOCK_CIRCUIT_MS = 60_000
export const NETWORK_FAILURE_THRESHOLD = 5
export const NETWORK_FAILURE_CIRCUIT_MS = 30_000
export const PERMISSION_CIRCUIT_MS = 3_600_000
export const QUOTA_CIRCUIT_MS = 3_600_000
export const ACCOUNT_SCOPE = '*'
export const PROBE_TIMEOUT_MS = 60_000

/** 主体校验 */
export const FAILURE_WINDOW_MS = 10 * 60 * 1000
export const LOCK_DURATION_MS = 15 * 60 * 1000
export const MAX_SIGNATURE_FAILURES = 5
export const MAX_FAILURE_ENTRIES = 10_000
export const NONCE_LENGTH = 32
export const SIGNATURE_LENGTH = 64
export const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
export const TIMESTAMP_PATTERN = /^\d{1,12}$/

/** access_token 刷新等待 */
export const WAIT_POLL_INTERVAL_MS = 100
export const WAIT_TIMEOUT_MS = 5000

/** IP 访问控制 */
export const IP_HASH_PREFIX = 'ip:v1:'
export const NAME_CACHE_TTL_MS = 30_000
export const SHORT_WINDOW_MS = 60_000
export const LONG_WINDOW_MS = 600_000
export const REPEAT_WINDOW_MS = 86_400_000
export const SOFT_SHORT_LIMIT = 60
export const SOFT_LONG_LIMIT = 300
export const SCAN_LIMIT = 100
export const HARD_SIGNATURE_LIMIT = 10
export const HARD_PAIRING_LIMIT = 5
export const SOFT_BLOCK_SHORT_MS = 60_000
export const SOFT_BLOCK_LONG_MS = 300_000
export const HARD_BLOCK_SIGNATURE_MS = 600_000
export const HARD_BLOCK_PAIRING_MS = 900_000
export const HARD_BLOCK_SCAN_MS = 3_600_000
export const HARD_BLOCK_REPEAT3_MS = 21_600_000
export const HARD_BLOCK_REPEAT5_MS = 86_400_000
export const MANUAL_BLOCK_MS = 604_800_000

/** 准入与幂等 */
export const TIMEZONE_OFFSET_MS = 8 * 3600_000
export const QUOTA_RETENTION_MS = 35 * MS_PER_DAY
export const IDEMPOTENCY_RETENTION_MS = 24 * 3600_000
export const IDEMPOTENCY_STUCK_MS = 10 * 60 * 1000
export const MAX_BUCKET_ENTRIES = 10_000
export const IDEMPOTENCY_KEY_PATTERN = /^[\x20-\x7E]{8,128}$/

/** 转发与上传 */
export const FIRST_BACKOFF_MS = 200
export const SECOND_BACKOFF_MS = 600
export const JITTER_RATIO = 0.2
export const ALLOWED_UPLOAD_MIME = new Set<string>(['image/jpeg', 'image/png', 'image/gif'])
export const MAGIC_NUMBERS: readonly { readonly mime: string; readonly bytes: readonly number[] }[] = [
    { mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
    { mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
    { mime: 'image/gif', bytes: [0x47, 0x49, 0x46, 0x38] },
]

/** 日志批量刷出 */
export const FLUSH_BATCH_SIZE = 20
export const FLUSH_INTERVAL_MS = 2000

/** 只读缓存的生存期：客户端档案与账号映射首次读取后缓存 60 秒 */
export const CACHE_TTL_MS = 60_000

/** 错误码 → HTTP 状态 */
export const STATUS_BY_CODE: Readonly<Record<ErrorCode, number>> = {
    BAD_REQUEST: 400,
    IDEMPOTENCY_KEY_REQUIRED: 400,
    AUTH_INVALID: 401,
    AUTH_REVOKED: 401,
    AUTH_FORBIDDEN: 403,
    IP_BLOCKED: 403,
    ACTION_UNKNOWN: 404,
    NOT_FOUND: 404,
    METHOD_NOT_ALLOWED: 405,
    IDEMPOTENT_INFLIGHT: 409,
    PAYLOAD_TOO_LARGE: 413,
    RATE_LIMITED: 429,
    INTERNAL_ERROR: 500,
    CREDENTIAL_INVALID: 500,
    CONFIG_MISSING: 500,
    UPSTREAM_UNAVAILABLE: 502,
    CIRCUIT_OPEN: 503,
    TOKEN_REFRESH_BUSY: 503,
}

/** 微信错误码分类集合：内容静态、只读，仅用 `.has()` 判定 */
export const TOKEN_EXPIRED_CODES = new Set<number>([40001, 40014, 42001])
export const PLATFORM_JITTER_CODES = new Set<number>([-1, 45002, 45003])
export const QUOTA_CODES = new Set<number>([45009, 45011, 45029])
/** 配额耗尽类错误给客户端的重试间隔（秒） */
export const QUOTA_RETRY_AFTER_SECONDS = 3600
export const PERMISSION_CODES = new Set<number>([48001, 40164, 40125, 40013])
export const NOT_DELIVERED_CODES = new Set<string>([
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'CERT_HAS_EXPIRED',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'ERR_SSL_WRONG_VERSION_NUMBER',
])

/**
 * 入口账号标识格式：账号别名即公众号 AppID（`wx` 开头的字母数字串），
 * 与项目侧 `APP_ID_PATTERN` 同口径——允许大小写字母、数字、下划线与短横线，长度 2~64。
 */
export const ACCOUNT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/
