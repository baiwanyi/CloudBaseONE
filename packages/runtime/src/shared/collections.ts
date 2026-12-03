/**
 * 跨函数共用集合设置：设备鉴权集合名的唯一来源。
 * 复用约定：共享鉴权域从本模块取用集合名，不在各函数 constants.ts 重复声明同名字符串。
 * 关键约束：集合名即数据库契约，变更须同步平台初始化清单；统一 cb_ 前缀。
 */

/** 设备鉴权集合：由 cloudbase 函数管理并注入共享鉴权域 */
export const SHARED_COLLECTIONS = {
    clients: 'cb_clients',
    pairings: 'cb_pairings',
    sessions: 'cb_sessions',
    nonces: 'cb_nonces',
} as const
