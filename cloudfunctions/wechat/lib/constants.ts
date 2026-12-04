/**
 * 公众号函数常量：集合名、保留期、上限与令牌类型在此收口。
 * 复用约定：集合名即数据库契约，函数内所有读写必须引用本文件；不得在业务模块重复字面量。
 * 关键约束：集合文档 ID 不含冒号（平台限制）；保留期以 expireAt 条件删除治理，不依赖平台 TTL。
 */

/** 本函数管理的集合：只用于公众号中转服务，与 cloudbase 的设备鉴权集合互不重叠 */
export const WECHAT_COLLECTIONS = {
    accounts: 'wx_accounts',
    tokens: 'wx_tokens',
    replies: 'wx_replies',
    events: 'wx_events',
    auditLogs: 'wx_audit_logs',
    users: 'wx_users',
    meta: 'wx_meta',
} as const

/** 账号解析缓存时长：写操作会主动失效，跨实例最迟一个周期生效 */
export const ACCOUNT_CACHE_TTL_MS = 60_000

/** 审计与事件保留期：30 天 */
export const AUDIT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/** 事件保留期：30 天 */
export const EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/** 回调时间戳允许的偏移：5 分钟 */
export const CALLBACK_WINDOW_SECONDS = 300

/** 上传体积上限：原始字节 6 MiB，低于 Web 适配层 8 MiB 硬限 */
export const MAX_UPLOAD_BYTES = 6 * 1024 * 1024

/** 默认微信接口域名：仅本地联调允许经环境变量覆盖 */
export const DEFAULT_API_BASE_URL = 'https://api.weixin.qq.com'

/** 默认请求超时：15 秒 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

/** 令牌类型：访问凭据与 jsapi_ticket 共用同一套缓存与锁 */
export const TOKEN_KINDS = {
    accessToken: 'access_token',
    jsapiTicket: 'jsapi_ticket',
} as const

/** 令牌类型联合 */
export type TokenKind = typeof TOKEN_KINDS[keyof typeof TOKEN_KINDS]

/** 管理面限流：单密钥 20 qps、突发 40 */
export const ADMIN_QPS = 20
export const ADMIN_BURST = 40

/** 回调单用户限频：每分钟 60 次，防刷被动回复 */
export const CALLBACK_WINDOW_MS = 60_000
export const CALLBACK_WINDOW_LIMIT = 60

/** 回调来源限流：单 IP 10 qps、突发 20 */
export const CALLBACK_QPS = 10
export const CALLBACK_BURST = 20

/** 账号别名规则：小写字母数字与连字符、下划线，2–32 位 */
export const ACCOUNT_ALIAS_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/u

/** AppID 规则：wx 前缀加 16 位十六进制 */
export const APPID_PATTERN = /^wx[0-9a-f]{16}$/u

/** EncodingAESKey 规则：43 位标准 base64 字符 */
export const AES_KEY_PATTERN = /^[A-Za-z0-9+/]{43}$/u

/** 消息加解密方式 */
export const MSG_MODES = ['plain', 'compatible', 'safe'] as const

/** 账号状态 */
export const ACCOUNT_STATUSES = ['active', 'disabled'] as const
