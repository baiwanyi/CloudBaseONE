/**
 * 跨函数共用集合设置：设备鉴权与公众号业务集合名的唯一来源。
 * 复用约定：中间件能力（IP 闸门、持久化日志、幂等、配额、熔断）的集合名随所属业务在此收口，
 * 两个云函数都从本模块取用，不在各自 constants.ts 重复声明同名字符串。
 * 关键约束：集合名即数据库契约，变更须同步平台初始化清单；统一 cb_ 前缀，公众号集合以
 * cb_wechat_ 命名空间与 cloudbase 自身集合隔离；wechat 建表、cloudbase 链式代理只读写。
 */

/** 设备鉴权集合：由 cloudbase 函数管理，两个函数共同注入共享鉴权域 */
export const SHARED_COLLECTIONS = {
    clients: 'cb_clients',
    pairings: 'cb_pairings',
    sessions: 'cb_sessions',
    nonces: 'cb_nonces',
} as const

/** 公众号集合：业务数据与中间件治理能力使用，wechat 建表、cloudbase 读写 */
export const WECHAT_COLLECTIONS = {
    accounts: 'cb_wechat_accounts',
    accountProfiles: 'cb_wechat_account_profiles',
    tokens: 'cb_wechat_tokens',
    idempotency: 'cb_wechat_idempotency',
    quota: 'cb_wechat_quota',
    ipGuard: 'cb_wechat_ip_guard',
    circuits: 'cb_wechat_circuits',
    logs: 'cb_wechat_request_logs',
} as const
