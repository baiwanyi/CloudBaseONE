/**
 * 设备鉴权端点限流适配层：把实例窗口、锁定阈值与设备级 QPS 绑定到中间件的通用原语。
 * 复用约定：滑动窗口、锁定表与令牌桶均来自 middleware，错误统一使用共享域的 rateLimited，
 * 本文件只保留设备鉴权的阈值、设备 QPS 取值与来源 IP 解析注入。
 * 关键约束：来源 IP 只取网关注入字段，绝不读取 X-Forwarded-For；锁定状态只在实例内存维护，
 * 不写日志、不回显 IP 明文；多实例按实例数放大，属已知口径；
 * 来源 IP 缺失时所有请求共享同一个键，只能限频不能锁定，否则一个攻击者即可锁死全部用户；
 * 缺失时每实例输出一次 requestContext 键名清单（不含取值），用于确定 CLOUDBASE_CLIENT_IP_FIELD。
 */
import type { ClientRecord } from '../../../packages/device-auth/src/types'
import type { CloudbaseFunctionConfig } from './config'
import { LOCK_DURATION_MS } from '../../../packages/device-auth/src/constants'
import { rateLimited } from '../../../packages/device-auth/src/errors'
import {
    createLockoutTable,
    createRateLimiter,
    createWindowCounter,
    isRecord,
    resolveClientIp as resolveGatewayClientIp,
} from '../../../packages/runtime/src/middleware'

/** 失败窗口：签名与配对各自独立计数 */
const signatureFailures = createWindowCounter()
const pairingAttempts = createWindowCounter()

/** 实例锁定表：键为类别与来源 IP 摘要，容量淘汰由中间件承担 */
const lockTable = createLockoutTable()

/** 设备级令牌桶：qps 与 burst 来自设备档案，超限返回 429 并带重试秒数 */
const clientRateLimiter = createRateLimiter({
    limited: (retryAfterSeconds: number) => rateLimited(retryAfterSeconds, '请求过于频繁，请稍后重试'),
})

/** 最大失败次数与锁定秒数 */
const MAX_FAILURES = 5
const PAIRING_LIMIT = 20
/** 来源 IP 缺失时的配对阈值：计数被所有来源共享，故放大且不进入硬锁 */
const UNKNOWN_IP_PAIRING_LIMIT = 200
const WINDOW_MS = 10 * 60 * 1000

/** 设备级 QPS 限流：qps 或 burst 非正数表示该设备不允许调用 */
export function guardClientRate(client: ClientRecord): void {
    clientRateLimiter.take(client._id, client.qps, client.burst)
}

/** 诊断开关：来源 IP 缺失时只在实例内输出一次，避免每个请求刷屏 */
let isIpDiagnosed = false

/**
 * 报告来源 IP 缺失：只输出 requestContext 的键名清单，不输出任何取值。
 * 用途是确定网关实际注入的字段名，据此配置 CLOUDBASE_CLIENT_IP_FIELD；
 * 键名为空说明网关不下发来源 IP，应据「无 IP 只限频不锁定」的现状调整防护策略。
 */
function reportMissingIp(event: unknown): void {
    if (isIpDiagnosed) {
        return
    }
    isIpDiagnosed = true
    const context = isRecord(event) ? event['requestContext'] : undefined
    const keys = isRecord(context) ? Object.keys(context).join(',') : '（无 requestContext）'
    console.error(`[ip-guard] 来源 IP 缺失，requestContext 键=${keys}；请据此配置 CLOUDBASE_CLIENT_IP_FIELD`)
}

/** 解析网关来源 IP：解析不到时输出一次诊断，便于固化字段名 */
export function resolveClientIp(event: unknown, config: CloudbaseFunctionConfig): string | null {
    const clientIp = resolveGatewayClientIp(event, config.clientIpField)
    if (clientIp === null) {
        reportMissingIp(event)
    }
    return clientIp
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

/** 配对入口前置限频：有来源 IP 时按来源计数并锁定，缺失时只做全局宽松限频 */
export function guardPairingAttempt(clientIp: string | null): void {
    const key = lockKey('pairing', clientIp)
    if (clientIp === null) {
        // 无来源 IP 时所有请求共享同一个键：锁定会退化成「一人打满、全员锁死」，因此只限频不锁定
        const attempts = pairingAttempts.bump(key, WINDOW_MS)
        if (attempts === UNKNOWN_IP_PAIRING_LIMIT + 1) {
            console.error('[ip-guard] 来源 IP 缺失，配对请求触发全局限频；请检查网关字段与 CLOUDBASE_CLIENT_IP_FIELD')
        }
        if (attempts > UNKNOWN_IP_PAIRING_LIMIT) {
            throw rateLimited(Math.ceil(WINDOW_MS / 1000), '配对请求过于频繁，请稍后重试')
        }
        return
    }
    assertNotLocked(key)
    if (pairingAttempts.bump(key, WINDOW_MS) > PAIRING_LIMIT) {
        setLock(key, Date.now() + LOCK_DURATION_MS)
        throw rateLimited(Math.ceil(LOCK_DURATION_MS / 1000), '配对请求过于频繁，请稍后重试')
    }
}

/**
 * 鉴权失败后计数：有来源 IP 时达到阈值即锁定该来源。
 * 无来源 IP 时只累计不锁定——全局锁会让一个攻击者锁死全部设备，此时改由 device-auth 的
 * 「clientId + IP」维度锁定兜底（键含 clientId，不会跨设备共享）。
 */
export function guardAfterAuthFailure(clientIp: string | null): void {
    const key = lockKey('signature', clientIp)
    if (clientIp === null) {
        signatureFailures.bump(key, WINDOW_MS)
        return
    }
    if (signatureFailures.bump(key, WINDOW_MS) >= MAX_FAILURES) {
        setLock(key, Date.now() + LOCK_DURATION_MS)
    }
}
