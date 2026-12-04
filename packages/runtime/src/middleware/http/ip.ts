/**
 * 来源 IP 解析层：规范化与网关注入字段探测。
 * 复用约定：只读取事件自带的 requestContext，绝不读取 X-Forwarded-For / X-Real-IP 等客户端
 * 可写请求头；字段名不确定时按内建候选顺序探测，也允许调用方显式指定覆盖项。
 * 关键约束：规范化的唯一目的是让同一地址只产生一种形态（去前导零、IPv6 小写、折叠
 * IPv4-mapped 地址），解析失败返回 null，由调用方决定「未知来源」的处置策略。
 */

import { isIP } from 'node:net'
import { isRecord } from '../guards'

/** 网关可能注入来源 IP 的候选字段，按优先级从高到低 */
const CLIENT_IP_FIELDS = ['sourceIp', 'sourceIP', 'clientIp', 'remoteAddress', 'remoteAddr'] as const

/** 规范化 IPv4：逐段去前导零，非法段或越界返回 null */
function normalizeIpv4(candidate: string): string | null {
    const segments = candidate.split('.')
    if (segments.length !== 4) {
        return null
    }
    const normalized: string[] = []
    for (const segment of segments) {
        if (!/^\d{1,3}$/.test(segment)) {
            return null
        }
        const value = Number.parseInt(segment, 10)
        if (value > 255) {
            return null
        }
        normalized.push(String(value))
    }
    return normalized.join('.')
}

/**
 * 规范化 IP：IPv4 逐段去前导零，IPv6 统一小写并去掉 zone id，
 * IPv4-mapped IPv6（`::ffff:1.2.3.4`）折叠为 IPv4，避免同一地址出现两种形态。
 * 非法输入返回 null，不做模糊兜底。
 */
export function normalizeIp(raw: string): string | null {
    const trimmed = raw.trim().replace(/^\[/, '').replace(/\]$/, '')
    if (trimmed.length === 0) {
        return null
    }
    const withoutZone = trimmed.split('%')[0] ?? trimmed
    const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(withoutZone)
    const candidate = mapped?.[1] ?? withoutZone
    if (candidate.includes(':')) {
        return isIP(candidate) === 6 ? candidate.toLowerCase() : null
    }
    return normalizeIpv4(candidate)
}

/**
 * 解析来源 IP。
 * fieldOverride 非空时只认该字段（用于网关字段实测后固化），否则先按候选字段顺序探测；
 * 候选全不命中时再遍历 requestContext 中字段名带 IP 语义（ip/addr/address 结尾）的字符串值，
 * 取第一个能规范化为合法 IP 的值——兼容网关自定义字段名，同时避免任意字符串影响来源判定；
 * 只读 requestContext 下的一层字符串字段，不遍历嵌套结构与请求头。
 */
export function resolveClientIp(event: unknown, fieldOverride: string | null = null): string | null {
    if (!isRecord(event)) {
        return null
    }
    const context = event['requestContext']
    if (!isRecord(context)) {
        return null
    }
    if (fieldOverride !== null) {
        const value = context[fieldOverride]
        return typeof value === 'string' ? normalizeIp(value) : null
    }
    for (const field of CLIENT_IP_FIELDS) {
        const value = context[field]
        if (typeof value !== 'string' || value.length === 0) {
            continue
        }
        const normalized = normalizeIp(value)
        if (normalized !== null) {
            return normalized
        }
    }
    // 按值兜底：字段名不含 IP 语义的条目一律跳过，避免回显参数等任意字符串影响来源判定
    for (const [field, value] of Object.entries(context)) {
        if (typeof value !== 'string' || value.length === 0) {
            continue
        }
        if (!/(?:ip|addr|address)$/iu.test(field)) {
            continue
        }
        const normalized = normalizeIp(value)
        if (normalized !== null) {
            return normalized
        }
    }
    return null
}
