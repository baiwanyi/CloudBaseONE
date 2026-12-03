/**
 * 链式代理治理装配：把 middleware 的通用治理工厂绑定到 cloudbase 的存储与公众号策略。
 * 复用约定：动作表来自 packages/runtime 共享层，配额档位、熔断分类与日窗口按公众号口径注入；
 * 存储走本函数的 GovernanceStore，集合名与 wechat 侧保持一致，错误构造沿用共享域错误体系。
 * 关键约束：治理状态全部落 cb_wechat_ 集合，本函数只读写不建表；票据只传递已治理结论，
 * 不传任何密钥原文；状态写回由本模块根据 wechat 响应的错误分类统一执行。
 */
import { GOVERNANCE_COLLECTIONS } from './constants'
import { governanceCircuitOpen, governanceLimited, GovernanceError } from './governance-errors'
import type { ActionRule } from '../../../packages/runtime/src/shared/action-registry'
import type { GovernanceStore } from './store'
import {
    createCircuitBreaker,
    createIdempotencyManager,
    createQuotaManager,
    createRateLimiter,
    sha256Hex,
    type CircuitBreaker,
    type CircuitFailureKind,
    type IdempotencyManager,
    type QuotaManager,
    type QuotaTier,
    type RateLimiter,
} from '../../../packages/runtime/src/middleware'
import { resolveAction } from '../../../packages/runtime/src/shared/action-registry'

/** 东八区偏移与日窗口：与 wechat 侧 quotaWindow 同口径 */
const TIMEZONE_OFFSET_MS = 8 * 3600_000
const MS_PER_DAY = 86_400_000

/** 熔断阈值：与 wechat 侧 constants 同口径 */
const ACCOUNT_SCOPE = '*'
const CIRCUIT_CACHE_TTL_MS = 30_000
const PERMISSION_CIRCUIT_MS = 3_600_000
const QUOTA_CIRCUIT_MS = 3_600_000
const IP_BLOCK_CIRCUIT_MS = 60_000
const NETWORK_FAILURE_CIRCUIT_MS = 30_000
const NETWORK_FAILURE_THRESHOLD = 5
const PROBE_TIMEOUT_MS = 60_000
const IDEMPOTENCY_RETENTION_MS = 24 * 3600_000
const IDEMPOTENCY_STUCK_MS = 10 * 60_000
const MAX_BUCKET_ENTRIES = 10_000

/** 配额档位判定：上传/发布单列，其余按 write 标记二分 */
function resolveQuotaTier(action: ActionRule): QuotaTier {
    if (action.upload) {
        return 'upload'
    }
    if (action.path === '/cgi-bin/freepublish/submit' || action.path.startsWith('/cgi-bin/message/mass/')) {
        return 'publish'
    }
    return action.write ? 'write' : 'read'
}

/** 东八区日键 */
function dayKey(now: number): string {
    const shifted = new Date(now + TIMEZONE_OFFSET_MS)
    const year = shifted.getUTCFullYear()
    const month = `${shifted.getUTCMonth() + 1}`.padStart(2, '0')
    const day = `${shifted.getUTCDate()}`.padStart(2, '0')
    return `${year}-${month}-${day}`
}

/** 次日 0 点后 1 小时：覆盖执行途中跨零点的残留预留 */
function nextDayExpiry(now: number): number {
    const shifted = now + TIMEZONE_OFFSET_MS
    const dayStart = Math.floor(shifted / MS_PER_DAY) * MS_PER_DAY
    return dayStart + MS_PER_DAY + 3600_000 - TIMEZONE_OFFSET_MS
}

/** 429 重试等待秒数 */
function secondsUntilNextDay(now: number): number {
    return Math.max(Math.ceil((nextDayExpiry(now) - 3600_000 - now) / 1000), 60)
}

/** 限额错误：治理域错误码 */
function limited(seconds: number, message: string): Error {
    return governanceLimited(seconds, message)
}

/** 熔断错误：503 */
function circuitOpenError(seconds: number): Error {
    return governanceCircuitOpen(seconds)
}

/** 熔断打开时长：按错误类型与码值分档 */
function openDurationMs(kind: CircuitFailureKind, errcode: number | null): number | null {
    if (kind === 'permission') {
        return errcode === 40164 ? IP_BLOCK_CIRCUIT_MS : PERMISSION_CIRCUIT_MS
    }
    if (kind === 'quota') {
        return QUOTA_CIRCUIT_MS
    }
    if (kind === 'business') {
        return null
    }
    return NETWORK_FAILURE_CIRCUIT_MS
}

/** 治理能力集合 */
export interface Governance {
    readonly limiter: RateLimiter
    readonly quota: (clientId: string, dailyQuota: Record<QuotaTier, number>) => QuotaManager
    readonly idempotency: IdempotencyManager
    readonly circuit: CircuitBreaker
    readonly resolveTier: (action: ActionRule) => QuotaTier
}

/** 创建治理能力：存储由调用方注入，便于测试隔离 */
export function createGovernance(store: GovernanceStore): Governance {
    const limiter = createRateLimiter({
        maxEntries: MAX_BUCKET_ENTRIES,
        limited: (seconds) => limited(seconds, '请求过于频繁，请稍后再试'),
    })

    const quota = (clientId: string, dailyQuota: Record<QuotaTier, number>): QuotaManager =>
        createQuotaManager({
            store: {
                get: (id) => store.getDoc(GOVERNANCE_COLLECTIONS.quota, id),
                insert: (id, value) => store.insertDoc(GOVERNANCE_COLLECTIONS.quota, id, value),
                inc: async (id, field, delta, initial) => {
                    await store.incField(GOVERNANCE_COLLECTIONS.quota, id, field, delta, initial)
                },
                incWhereLessThan: (id, field, delta, limit) =>
                    store.incWhereLessThan(GOVERNANCE_COLLECTIONS.quota, id, field, delta, limit),
                remove: (id) => store.removeDoc(GOVERNANCE_COLLECTIONS.quota, id),
            },
            limits: dailyQuota,
            quotaId: (tier, now) => `${clientId}:${dayKey(now)}:${tier}`,
            reserveId: (tier, key, now) => `${clientId}:${dayKey(now)}:${tier}:reserve:${key}`,
            nextDayExpiry,
            secondsUntilNextDay,
            limited,
            noQuotaMessage: (tier) => `${tier} 档今日额度已用尽`,
        })

    const idempotency = createIdempotencyManager({
        store: {
            get: (id) => store.getDoc(GOVERNANCE_COLLECTIONS.idempotency, id),
            insert: (id, value) => store.insertDoc(GOVERNANCE_COLLECTIONS.idempotency, id, value),
            set: (id, value) => store.setDoc(GOVERNANCE_COLLECTIONS.idempotency, id, value),
        },
        recordId: (clientId, action, key) => sha256Hex(`${clientId}:${action}:${key}`),
        stuckMs: IDEMPOTENCY_STUCK_MS,
        expiry: (now) => now + IDEMPOTENCY_RETENTION_MS,
        missingKey: () =>
            new GovernanceError({ code: 'IDEMPOTENCY_KEY_REQUIRED', message: '缺少幂等键' }),
        conflict: (seconds) =>
            new GovernanceError({
                code: 'IDEMPOTENT_INFLIGHT',
                message: '同一请求正在处理中',
                retryable: true,
                retryAfterSeconds: seconds,
            }),
        onStuck: () => {
            // 占位超时的告警由调用方统一记录，本模块不做日志副作用
        },
        replayFields: (action) => resolveAction(action)?.replayFields ?? [],
    })

    const circuit = createCircuitBreaker({
        store: {
            get: (id) => store.getDoc(GOVERNANCE_COLLECTIONS.circuits, id),
            set: (id, value) => store.setDoc(GOVERNANCE_COLLECTIONS.circuits, id, value),
            updateWhere: (id, condition, value) =>
                store.updateWhere(GOVERNANCE_COLLECTIONS.circuits, { _id: id, ...condition }, value),
            remove: (id) => store.removeDoc(GOVERNANCE_COLLECTIONS.circuits, id),
        },
        cacheTtlMs: CIRCUIT_CACHE_TTL_MS,
        recordId: (scope) => scope,
        openDurationMs,
        networkFailureThreshold: NETWORK_FAILURE_THRESHOLD,
        networkFailureMs: NETWORK_FAILURE_CIRCUIT_MS,
        probeTimeoutMs: PROBE_TIMEOUT_MS,
        circuitOpen: circuitOpenError,
    })

    return { limiter, quota, idempotency, circuit, resolveTier: resolveQuotaTier }
}

/** 熔断器作用域：账号级与动作级 */
export function circuitScopes(account: string, action: string): readonly string[] {
    return [`${account}:${ACCOUNT_SCOPE}`, `${account}:${action}`]
}
