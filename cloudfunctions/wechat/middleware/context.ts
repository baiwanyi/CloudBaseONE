/**
 * 公众号函数作用域：在统一计时作用域上承载账号、鉴权方式与能力名。
 * 复用约定：公共字段与计时起点在此初始化，响应 meta 与审计日志共用同一份取值。
 * 关键约束：作用域不得承载原始请求体、令牌、AppSecret 或完整密钥；
 * 账号字段由路由级守卫回填，handler 不得自行改写以绕过账号校验。
 */
import type { ScopeSeed } from '../../../packages/runtime/src/middleware'
import type { TimedScope } from '../lib/response'

/** 鉴权方式：管理密钥、微信回调签名或公开端点 */
export type AuthMode = 'admin' | 'callback' | 'public'

/** 公众号函数作用域 */
export interface WechatScope extends TimedScope {
    account: string | null
    appid: string | null
    authMode: AuthMode
    /** 管理密钥摘要前缀：仅用于日志关联，不可反推密钥 */
    keyId: string | null
    /** 本次调用的能力名或管理动作名 */
    capability: string | null
}

/** 创建作用域：只填确定性初值，请求相关字段由入口工厂回填 */
export function createWechatScope(seed: ScopeSeed): WechatScope {
    return {
        requestId: seed.requestId,
        startedAt: seed.startedAt,
        clientIp: null,
        bodyBytes: 0,
        bodyDigest: '',
        startMono: performance.now(),
        action: 'wechat/router',
        account: null,
        appid: null,
        authMode: 'public',
        keyId: null,
        capability: null,
    }
}
