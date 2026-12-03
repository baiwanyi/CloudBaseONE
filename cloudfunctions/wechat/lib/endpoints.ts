/**
 * 平台端点常量层：集中公众号云函数对外 HTTP 路径与前缀。
 * 复用约定：路由分发、接口契约与接入层只引用本文件常量，不再内联路径字面量；
 * 设备鉴权端点由统一 `cloudbase` 云函数承载，本函数只保留公众号业务端点。
 * 关键约束：常量值即对外契约，变更等同破坏性升级，须同步入口路由与客户端。
 */
export const API_PREFIX = '/wechat'

export const ENDPOINTS = {
    accountsSync: '/v1/accounts/sync',
    actions: '/v1/actions',
    ips: '/v1/security/ips',
    ipsPrefix: '/v1/security/ips/',
    invoke: '/v1/invoke',
} as const

/** 微信上游 Token 端点：换取 access_token 的唯一入口，受刷新权 CAS 保护 */
export const UPSTREAM_ENDPOINTS = {
    token: '/cgi-bin/token',
    stableToken: '/cgi-bin/stable_token',
} as const
