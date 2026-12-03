/**
 * 链式代理验票守卫：校验 cloudbase 签发的内部票据，取代 wechat 侧的设备会话校验。
 * 复用约定：票据验签复用 middleware 的 verifyInternalTicket，密钥与有效期由本函数配置注入；
 * 验票通过后只返回票据声明中的身份与绑定字段，不查会话集合、不接触任何密钥原文。
 * 关键约束：票据 bodyDigest / clientIp 必须与当前请求一致，防止票据被挪用到其它报文或来源；
 * 验票失败一律 AUTH_INVALID，不区分具体原因，避免向调用方暴露内部协议细节。
 */
import { getConfig } from './config'
import { authInvalid, badRequest } from './errors'
import type { RequestScope } from './requestScope'
import { normalizeIp, verifyInternalTicket } from '../../../packages/runtime/src/middleware'

/** 票据请求头：cloudbase 链式调用时注入 */
const TICKET_HEADER = 'x-wx-internal-ticket'

/** 原客户端 IP 头：cloudbase 经公网网关转发时显式携带，防止出口 IP 覆盖票据声明 */
const CLIENT_IP_HEADER = 'x-wx-client-ip'

/** 验票后的身份上下文 */
export interface TicketContext {
    readonly clientId: string
    readonly action: string
    readonly account: string
    readonly clientIp: string | null
}

/** 从请求头读取并校验内部票据 */
export function verifyTicket(
    scope: RequestScope,
    headers: Record<string, string>,
    bodyDigest: string,
): TicketContext {
    const config = getConfig()
    const token = headers[TICKET_HEADER]
    if (token === undefined || token.length === 0) {
        throw authInvalid('缺少内部调用票据')
    }
    const result = verifyInternalTicket(token, {
        secret: config.internalSecret,
        issuer: 'cloudbase',
        audience: 'wechat',
        ttlMs: config.ticketTtlMs,
    })
    if (!result.ok) {
        throw authInvalid('内部调用票据无效')
    }
    const { claims } = result
    if (claims.bodyDigest !== bodyDigest) {
        throw badRequest('请求正文与票据不匹配')
    }
    // 公网网关转发后 scope.clientIp 是 cloudbase 的出口 IP，票据声明的原 IP 只能经专用头取回；
    // 头值与票据签名绑定，客户端无法伪造通过验签的 IP。
    const rawClientIp = headers[CLIENT_IP_HEADER]
    const requestIp = rawClientIp === undefined || rawClientIp === '' ? null : normalizeIp(rawClientIp)
    if (claims.clientIp !== requestIp) {
        throw authInvalid('请求来源与票据不匹配')
    }
    scope.clientIp = claims.clientIp
    scope.clientId = claims.clientId
    scope.action = claims.action
    scope.account = claims.account
    return {
        clientId: claims.clientId,
        action: claims.action,
        account: claims.account,
        clientIp: claims.clientIp,
    }
}
