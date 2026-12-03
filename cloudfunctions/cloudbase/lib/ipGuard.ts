/**
 * 设备鉴权端点限流适配层：把实例窗口与锁定阈值绑定到中间件的通用锁定表。
 * 复用约定：滑动窗口与锁定表均来自 middleware，错误统一使用共享域的 rateLimited，
 * 本文件只保留设备鉴权的阈值与来源 IP 解析注入。
 * 关键约束：来源 IP 只取网关注入字段，绝不读取 X-Forwarded-For；锁定状态只在实例内存维护，
 * 不写日志、不回显 IP 明文；多实例按实例数放大，属已知口径。
 */
import type { CloudbaseFunctionConfig } from './config'
import { LOCK_DURATION_MS } from '../../../packages/device-auth/src/constants'
import { rateLimited } from '../../../packages/device-auth/src/errors'
import { createLockoutTable, createWindowCounter, resolveClientIp as resolveGatewayClientIp } from '../../../packages/runtime/src/middleware'

/** 失败窗口：签名与配对各自独立计数 */
const signatureFailures = createWindowCounter()
const pairingAttempts = createWindowCounter()

/** 实例锁定表：键为类别与来源 IP 摘要，容量淘汰由中间件承担 */
const lockTable = createLockoutTable()

/** 最大失败次数与锁定秒数 */
const MAX_FAILURES = 5
const PAIRING_LIMIT = 20
const WINDOW_MS = 10 * 60 * 1000

/** 解析网关来源 IP */
export function resolveClientIp(event: unknown, config: CloudbaseFunctionConfig): string | null {
    return resolveGatewayClientIp(event, config.clientIpField)
}

/** 锁键：只保留类别与规范化 IP，不写明文日志 */
function lockKey(kind: 'signature' | 'pairing', ip: string | null): string {
    return `${kind}|${ip ?? 'unknown'}`
}

/** 检查是否处于锁定期 */
function assertNotLocked(key: string): void {
    const lockedUntil = lockTable.lockedUntil(key)
    if (lockedUntil === null) return
    throw rateLimited(Math.ceil((lockedUntil - Date.now()) / 1000), '请求失败次数过多，请稍后重试')
}

/** 记录锁定：容量上限与淘汰由通用锁定表承担 */
function setLock(key: string, lockedUntil: number): void {
    lockTable.lock(key, lockedUntil)
}

/** 配对入口前置限频 */
export function guardPairingAttempt(clientIp: string | null): void {
    const key = lockKey('pairing', clientIp)
    assertNotLocked(key)
    if (pairingAttempts.bump(key, WINDOW_MS) > PAIRING_LIMIT) {
        setLock(key, Date.now() + LOCK_DURATION_MS)
        throw rateLimited(Math.ceil(LOCK_DURATION_MS / 1000), '配对请求过于频繁，请稍后重试')
    }
}

/** 鉴权失败后计数；达到阈值即锁定该来源 */
export function guardAfterAuthFailure(clientIp: string | null): void {
    const key = lockKey('signature', clientIp)
    if (signatureFailures.bump(key, WINDOW_MS) >= MAX_FAILURES) {
        setLock(key, Date.now() + LOCK_DURATION_MS)
    }
}
