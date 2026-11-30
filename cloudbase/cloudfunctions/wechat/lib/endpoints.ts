/**
 * 平台端点常量层：集中对外 HTTP 路径、路径前缀与微信上游 Token 端点。
 * 复用约定：路由分发、接口契约与 Token 换取只引用本文件常量，不再内联路径字面量；
 * 动作表的 /cgi-bin/... 上游路径继续由 actions.ts 单一管理，不在本文件重复登记。
 * 关键约束：常量值即对外契约，变更等同破坏性升级，须同步入口路由与客户端；
 * 前缀常量用于 startsWith 与 slice，长度参与截取，禁止随意增删尾部斜杠。
 */

import { API_VERSION } from '../../../shared/contract'

/** 云函数网关路径前缀 */
export const API_PREFIX = '/wechat'

/** 对外平台接口版本：统一定义在 shared/contract，此处 re-export 保持既有引用路径 */
export { API_VERSION }

/** 平台对外 HTTP 端点：键为语义名，值为完整路径字面量 */
export const ENDPOINTS = {
    pair: '/v1/auth/pair',
    session: '/v1/auth/session',
    refresh: '/v1/auth/refresh',
    logout: '/v1/auth/logout',
    devices: '/v1/auth/devices',
    devicesPrefix: '/v1/auth/devices/',
    actions: '/v1/actions',
    ips: '/v1/security/ips',
    ipsPrefix: '/v1/security/ips/',
    invoke: '/v1/invoke',
} as const

/** 微信上游 Token 端点：换取访问令牌的唯一入口，受刷新权 CAS 保护 */
export const UPSTREAM_ENDPOINTS = {
    token: '/cgi-bin/token',
    stableToken: '/cgi-bin/stable_token',
} as const
