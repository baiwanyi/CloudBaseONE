/**
 * 准入保护：实例级令牌桶（L1）、分布式日配额四档（L2）、强制幂等键与三状态幂等记录。
 * 复用约定：配额按**逻辑请求**计，一次请求内部的重试与 Token 刷新不重复扣减；
 * `upload` / `publish` 额度稀缺且不可逆，走「预留 → 执行 → 回滚」，其余两档先自增后判断；
 * 配额回滚与幂等写回的失败降级复用 cloudbase/middleware 的副作用安全执行工具。
 * 关键约束：令牌桶与配额档位判定都必须先落在动作表声明上——把写动作误标成只读会让它
 * 按更宽松的额度执行；幂等键缺失一律 400，绝不「先执行再补键」。
 */
import {
    COLLECTIONS,
    IDEMPOTENCY_KEY_PATTERN,
    IDEMPOTENCY_RETENTION_MS,
    IDEMPOTENCY_STUCK_MS,
    MAX_BUCKET_ENTRIES,
    MS_PER_DAY,
    QUOTA_RETENTION_MS,
    TIMEZONE_OFFSET_MS,
} from './constants'
import { sha256Hex } from './crypto'
import { ProxyError, badRequest, internalError, rateLimited } from './errors'
import { logAlert } from './logger'
import { MSG } from './messageTexts'
import { getDoc, incField, insertDoc, removeDoc, updateDoc } from './repository'
import type { ActionRule, BucketState, ClientRecord, IdempotencyOutcome, QuotaTier } from '../types'
import { runSideEffectSafely } from '../../../middleware'

const buckets = new Map<string, BucketState>()

/** 仅供测试清空令牌桶 */
export function resetBuckets(): void {
    buckets.clear()
}

/** 淘汰最旧的一条桶状态，防止随机 clientId 把内存撑爆 */
function evictOldestBucket(): void {
    const oldest = buckets.keys().next()
    if (!oldest.done) {
        buckets.delete(oldest.value)
    }
}

/**
 * L1 实例令牌桶：`tokens = min(burst, tokens + elapsedMs * qps / 1000)`，不足 1 即 429。
 * 实例级实现，多实例时总 QPS 上限约等于「实例数 × 单实例 QPS」，家庭场景可接受。
 */
export function takeRateToken(client: ClientRecord): void {
    const now = Date.now()
    const current = buckets.get(client._id)
    if (current === undefined) {
        if (buckets.size >= MAX_BUCKET_ENTRIES) {
            evictOldestBucket()
        }
        buckets.set(client._id, { tokens: Math.max(client.burst - 1, 0), lastRefillAt: now })
        return
    }
    const elapsedMs = now - current.lastRefillAt
    const refilled = Math.min(client.burst, current.tokens + (elapsedMs * client.qps) / 1000)
    if (refilled < 1) {
        buckets.set(client._id, { tokens: refilled, lastRefillAt: now })
        throw rateLimited(1, MSG.guard.rateLimited)
    }
    buckets.set(client._id, { tokens: refilled - 1, lastRefillAt: now })
}

/** 判定动作属于哪一档配额：上传与发布单列，其余按 write 标记二分 */
export function resolveQuotaTier(action: ActionRule): QuotaTier {
    if (action.upload) {
        return 'upload'
    }
    if (action.path === '/cgi-bin/freepublish/submit' || action.path.startsWith('/cgi-bin/message/mass/')) {
        return 'publish'
    }
    return action.write ? 'write' : 'read'
}

/** 按东八区取日期键 YYYY-MM-DD */
function dayKey(now: number): string {
    const shifted = new Date(now + TIMEZONE_OFFSET_MS)
    const year = shifted.getUTCFullYear()
    const month = `${shifted.getUTCMonth() + 1}`.padStart(2, '0')
    const day = `${shifted.getUTCDate()}`.padStart(2, '0')
    return `${year}-${month}-${day}`
}

/** 次日 0 点（东八区）后 1 小时的时间戳：预留记录的 TTL，覆盖执行途中被终止的残留 */
function nextDayExpiry(now: number): number {
    const shifted = now + TIMEZONE_OFFSET_MS
    const dayStart = Math.floor(shifted / MS_PER_DAY) * MS_PER_DAY
    return dayStart + MS_PER_DAY + 3600_000 - TIMEZONE_OFFSET_MS
}

/** 距离次日 0 点的秒数：用于 429 的 retryAfterSeconds */
function secondsUntilNextDay(now: number): number {
    const remaining = nextDayExpiry(now) - 3600_000 - now
    return Math.max(Math.ceil(remaining / 1000), 60)
}

/** 配额主计数键 */
function quotaId(clientId: string, tier: QuotaTier, now: number): string {
    return `${clientId}:${dayKey(now)}:${tier}`
}

/** 读主计数：缺失按 0 处理 */
async function readQuotaCount(id: string): Promise<number> {
    const record = await getDoc(COLLECTIONS.quota, id)
    if (record === null) {
        return 0
    }
    const count = record['count']
    return typeof count === 'number' ? count : 0
}

/**
 * 消耗一次配额。
 * read / write：先自增再判断，允许超发至多「并发数 − 1」条，换取无锁实现；
 * upload / publish：先用幂等键插入预留记录（唯一键冲突即视为已占用），再自增主计数。
 */
export async function consumeQuota(
    client: ClientRecord,
    tier: QuotaTier,
    idempotencyKey: string | null,
): Promise<void> {
    const limit = client.dailyQuota[tier]
    if (limit <= 0) {
        throw rateLimited(secondsUntilNextDay(Date.now()), MSG.guard.noQuota(tier))
    }
    const now = Date.now()
    const id = quotaId(client._id, tier, now)
    const isScarce = tier === 'upload' || tier === 'publish'

    if (!isScarce) {
        await incField(COLLECTIONS.quota, id, 'count', 1, { expireAt: now + QUOTA_RETENTION_MS })
        const count = await readQuotaCount(id)
        if (count > limit) {
            throw rateLimited(secondsUntilNextDay(now), MSG.guard.quotaUsedUp(tier))
        }
        return
    }

    if (idempotencyKey === null) {
        throw internalError(MSG.guard.scarceNeedsKey, 'idempotency')
    }
    const current = await readQuotaCount(id)
    if (current >= limit) {
        throw rateLimited(secondsUntilNextDay(now), MSG.guard.quotaUsedUp(tier))
    }
    const reserveId = `${id}:reserve:${idempotencyKey}`
    const isReserved = await insertDoc(COLLECTIONS.quota, reserveId, {
        count: 1,
        expireAt: nextDayExpiry(now),
    })
    if (!isReserved) {
        throw rateLimited(secondsUntilNextDay(now), MSG.guard.quotaOccupied(tier))
    }
    await incField(COLLECTIONS.quota, id, 'count', 1, { expireAt: now + QUOTA_RETENTION_MS })
}

/** 回滚配额：稀缺档位执行失败后调用，同时删掉预留记录让同一幂等键可以重试 */
export async function releaseQuota(
    client: ClientRecord,
    tier: QuotaTier,
    idempotencyKey: string | null,
): Promise<void> {
    if (tier !== 'upload' && tier !== 'publish') {
        return
    }
    if (idempotencyKey === null) {
        return
    }
    const now = Date.now()
    const id = quotaId(client._id, tier, now)
    // 回滚失败只影响额度精度，不阻断错误返回；预留记录会随 TTL 清理
    await runSideEffectSafely(MSG.guard.quotaRollback, async () => {
        await removeDoc(COLLECTIONS.quota, `${id}:reserve:${idempotencyKey}`)
        await incField(COLLECTIONS.quota, id, 'count', -1, { expireAt: now + QUOTA_RETENTION_MS })
    })
}

/**
 * 归一幂等键：非幂等写动作缺失即 400；只读动作传了也忽略。
 * 返回 null 表示本次调用不走幂等占位。
 */
export function normalizeIdempotencyKey(action: ActionRule, rawKey: string | null): string | null {
    const trimmed = rawKey === null ? '' : rawKey.trim()
    if (trimmed.length === 0) {
        if (!action.idempotent && action.write) {
            throw new ProxyError({
                code: 'IDEMPOTENCY_KEY_REQUIRED',
                message: MSG.guard.keyRequired,
                kind: 'idempotency',
            })
        }
        return null
    }
    if (!IDEMPOTENCY_KEY_PATTERN.test(trimmed)) {
        throw badRequest(MSG.guard.keyFormat)
    }
    if (!action.write) {
        return null
    }
    return trimmed
}

/** 计算幂等记录主键：包含 clientId 与 action 两个维度，跨设备、跨动作都不会碰撞 */
export function toIdempotencyRecordId(clientId: string, actionName: string, key: string): string {
    return sha256Hex(`${clientId}:${actionName}:${key}`)
}

/**
 * 占位：插入 pending 记录。
 * 主键冲突时按状态分流——done 回放首次结果、failed 允许同键重跑、pending 未满 10 分钟让客户端退避，
 * pending 已满 10 分钟则**不自动重占**（首次可能其实已成功，自动重占会产生重复草稿或二次群发）。
 */
export async function claimIdempotency(
    client: ClientRecord,
    actionName: string,
    key: string,
    requestId: string,
): Promise<IdempotencyOutcome> {
    const recordId = toIdempotencyRecordId(client._id, actionName, key)
    const now = Date.now()
    const isInserted = await insertDoc(COLLECTIONS.idempotency, recordId, {
        clientId: client._id,
        action: actionName,
        status: 'pending',
        result: null,
        errorCode: null,
        createdAt: now,
        completedAt: null,
        expireAt: now + IDEMPOTENCY_RETENTION_MS,
    })
    if (isInserted) {
        return { kind: 'execute', recordId, replayData: null, retryAfterSeconds: 0 }
    }

    const existing = await getDoc(COLLECTIONS.idempotency, recordId)
    if (existing === null) {
        // 记录刚被 TTL 清掉：按可执行处理，写回时会重新落占位
        return { kind: 'execute', recordId, replayData: null, retryAfterSeconds: 0 }
    }
    const status = existing['status']
    if (status === 'done') {
        const result = existing['result']
        return {
            kind: 'replay',
            recordId,
            replayData: result !== null && typeof result === 'object' && !Array.isArray(result) ? (result as Record<string, unknown>) : null,
            retryAfterSeconds: 0,
        }
    }
    if (status === 'failed') {
        const isReclaimed = await updateDoc(COLLECTIONS.idempotency, recordId, {
            status: 'pending',
            errorCode: null,
            createdAt: now,
            completedAt: null,
        })
        if (isReclaimed > 0) {
            return { kind: 'execute', recordId, replayData: null, retryAfterSeconds: 0 }
        }
        return { kind: 'conflict', recordId, replayData: null, retryAfterSeconds: 5 }
    }

    const createdAt = existing['createdAt']
    const age = typeof createdAt === 'number' ? now - createdAt : IDEMPOTENCY_STUCK_MS
    if (age < IDEMPOTENCY_STUCK_MS) {
        const remaining = Math.ceil((IDEMPOTENCY_STUCK_MS - age) / 1000)
        return { kind: 'conflict', recordId, replayData: null, retryAfterSeconds: remaining }
    }
    await logAlert(requestId, MSG.guard.stuck(client._id, actionName, recordId), {
        clientId: client._id,
        action: actionName,
    })
    return { kind: 'conflict', recordId, replayData: null, retryAfterSeconds: 60 }
}

/** 结束占位为成功：只回写 replayFields 列出的业务标识，不落正文 */
export async function completeIdempotency(
    recordId: string,
    result: Record<string, unknown> | null,
    replayFields: readonly string[],
): Promise<void> {
    let replayData: Record<string, unknown> | null = null
    if (result !== null && replayFields.length > 0) {
        const picked: Record<string, unknown> = {}
        for (const field of replayFields) {
            const value = result[field]
            if (value !== undefined) {
                picked[field] = value
            }
        }
        replayData = Object.keys(picked).length > 0 ? picked : null
    }
    await updateDoc(COLLECTIONS.idempotency, recordId, {
        status: 'done',
        result: replayData,
        errorCode: null,
        completedAt: Date.now(),
    })
}

/** 结束占位为失败：写入 failed 让同一个键可以重新执行 */
export async function failIdempotency(recordId: string, errorCode: string): Promise<void> {
    // 写回失败会让该键停在 pending，由超时告警与人工处置兜底
    await runSideEffectSafely(MSG.guard.idempotencyWriteback, async () => {
        await updateDoc(COLLECTIONS.idempotency, recordId, {
            status: 'failed',
            errorCode,
            completedAt: Date.now(),
        })
    })
}
