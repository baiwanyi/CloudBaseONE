/**
 * 函数间内部票据：签发与验签短期 HMAC 凭据，用于云函数链式调用的身份传递。
 * 复用约定：签名规范化与摘要比较复用本目录的 crypto 原语；票据声明字段由调用方传入，
 * 本模块不读取环境变量、不访问数据库，也不绑定任何具体业务动作。
 * 关键约束：票据必须绑定请求摘要与 audience，过期或字段不一致即拒绝；nonce 防重放由调用方
 * 按自身存储能力实现，本模块只保证签名与有效期校验；密钥不得下发客户端或写入日志。
 */

import { canonicalJson, hmacSha256Hex, isEqualDigest, randomHex } from './crypto'

/** 票据声明：链式调用中需要跨越函数边界的绑定字段 */
export interface InternalTicketClaims {
    /** 签发方标识 */
    readonly issuer: string
    /** 接收方标识：防止票据被投向其它函数 */
    readonly audience: string
    /** 调用方设备标识 */
    readonly clientId: string
    /** 目标业务动作 */
    readonly action: string
    /** 目标公众号账号 */
    readonly account: string
    /** 请求体摘要：绑定原始报文，防止票据被挪用到其它请求 */
    readonly bodyDigest: string
    /** 网关注入的原客户端 IP：链式转发后不能被出口 IP 覆盖 */
    readonly clientIp: string | null
    /** 一次性随机串：调用方据此做防重放 */
    readonly nonce: string
    /** 过期时间（毫秒时间戳） */
    readonly expiresAt: number
}

/** 票据字符串与声明的组合 */
export interface InternalTicket {
    readonly claims: InternalTicketClaims
    readonly token: string
}

/** 票据工厂选项 */
export interface InternalTicketOptions {
    /** 共享密钥：两函数配置同一值，至少 32 字节 */
    readonly secret: string
    /** 票据有效期毫秒数 */
    readonly ttlMs: number
    /** 签发方标识 */
    readonly issuer: string
    /** 接收方标识 */
    readonly audience: string
}

/** 票据验签结果 */
export type TicketVerification =
    | { readonly ok: true; readonly claims: InternalTicketClaims }
    | { readonly ok: false; readonly reason: 'malformed' | 'audience' | 'expired' | 'signature' }

/** 签名规范化：字段顺序固定，与声明对象键序无关 */
function canonicalClaims(claims: InternalTicketClaims): string {
    return canonicalJson({
        issuer: claims.issuer,
        audience: claims.audience,
        clientId: claims.clientId,
        action: claims.action,
        account: claims.account,
        bodyDigest: claims.bodyDigest,
        clientIp: claims.clientIp,
        nonce: claims.nonce,
        expiresAt: claims.expiresAt,
    })
}

/** 生成票据：nonce 与有效期由本模块生成，调用方负责把 nonce 记入防重放表 */
export function issueInternalTicket(
    options: InternalTicketOptions,
    input: Omit<InternalTicketClaims, 'issuer' | 'audience' | 'nonce' | 'expiresAt'>,
): InternalTicket {
    const claims: InternalTicketClaims = {
        ...input,
        issuer: options.issuer,
        audience: options.audience,
        nonce: randomHex(16),
        expiresAt: Date.now() + options.ttlMs,
    }
    const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
    const signature = hmacSha256Hex(options.secret, canonicalClaims(claims))
    return { claims, token: `${payload}.${signature}` }
}

/** 收窄票据声明：任一段缺失或类型不符即返回 null */
function readClaims(payload: string): InternalTicketClaims | null {
    let decoded: unknown
    try {
        decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    } catch {
        return null
    }
    if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
        return null
    }
    const raw = decoded as Record<string, unknown>
    const issuer = raw['issuer']
    const audience = raw['audience']
    const clientId = raw['clientId']
    const action = raw['action']
    const account = raw['account']
    const bodyDigest = raw['bodyDigest']
    const clientIp = raw['clientIp']
    const nonce = raw['nonce']
    const expiresAt = raw['expiresAt']
    if (
        typeof issuer !== 'string' ||
        typeof audience !== 'string' ||
        typeof clientId !== 'string' ||
        typeof action !== 'string' ||
        typeof account !== 'string' ||
        typeof bodyDigest !== 'string' ||
        (clientIp !== null && typeof clientIp !== 'string') ||
        typeof nonce !== 'string' ||
        typeof expiresAt !== 'number'
    ) {
        return null
    }
    return {
        issuer,
        audience,
        clientId,
        action,
        account,
        bodyDigest,
        clientIp,
        nonce,
        expiresAt,
    }
}

/** 校验票据：先形状、再 audience、再有效期、最后常量时间比较签名 */
export function verifyInternalTicket(token: string, options: InternalTicketOptions): TicketVerification {
    const separatorIndex = token.indexOf('.')
    if (separatorIndex <= 0) {
        return { ok: false, reason: 'malformed' }
    }
    const payload = token.slice(0, separatorIndex)
    const signature = token.slice(separatorIndex + 1)
    if (signature.length === 0 || signature.includes('.')) {
        return { ok: false, reason: 'malformed' }
    }
    const claims = readClaims(payload)
    if (claims === null) {
        return { ok: false, reason: 'malformed' }
    }
    if (claims.audience !== options.audience || claims.issuer !== options.issuer) {
        return { ok: false, reason: 'audience' }
    }
    if (claims.expiresAt <= Date.now()) {
        return { ok: false, reason: 'expired' }
    }
    if (!isEqualDigest(signature, hmacSha256Hex(options.secret, canonicalClaims(claims)))) {
        return { ok: false, reason: 'signature' }
    }
    return { ok: true, claims }
}
