/**
 * 熔断与降级：状态落库保证跨实例一致，半开探测权用 CAS 抢占。
 * 复用约定：熔断拦在鉴权之后、转发之前；熔断期间直接 503 且**不向上游发请求、不扣日配额**——
 * 熔断的意义就是省掉无意义的额度消耗；30 秒状态缓存复用 cloudbase/middleware 的 TTL 缓存。
 * 关键约束：状态必须落库而非放实例内存，否则一个实例已因 40164 熔断、另一个实例仍在向微信发请求，
 * 且「只放行 1 个探测」也无法保证；到期后只放行一个探测请求，避免恢复瞬间被积压请求打垮。
 */
import {
    ACCOUNT_SCOPE,
    CIRCUIT_CACHE_TTL_MS,
    COLLECTIONS,
    IP_BLOCK_CIRCUIT_MS,
    NETWORK_FAILURE_CIRCUIT_MS,
    NETWORK_FAILURE_THRESHOLD,
    PERMISSION_CIRCUIT_MS,
    PROBE_TIMEOUT_MS,
    QUOTA_CIRCUIT_MS,
} from './constants'
import { circuitOpen } from './errors'
import { getDoc, removeDoc, setDoc, updateWhere } from './repository'
import type { CircuitRecord, DeliveryState } from '../types'
import { createTtlCache } from '../../../packages/runtime/src/middleware'

/** 状态缓存：「无熔断记录」也会被缓存，避免每个请求都回源 */
const cache = createTtlCache<CircuitRecord | null>(CIRCUIT_CACHE_TTL_MS)

/** 仅供测试重置熔断缓存 */
export function resetCircuitCache(): void {
    cache.clear()
}

/** 熔断记录主键：`账号:动作范围` */
export function toCircuitId(account: string, actionScope: string): string {
    return `${account}:${actionScope}`
}

/** 收窄熔断记录 */
function toCircuitRecord(raw: Record<string, unknown>, id: string): CircuitRecord {
    const state = raw['state']
    const until = raw['until']
    const failures = raw['failures']
    const openedAt = raw['openedAt']
    const updatedAt = raw['updatedAt']
    return {
        _id: id,
        state: state === 'probing' ? 'probing' : 'open',
        until: typeof until === 'number' ? until : 0,
        failures: typeof failures === 'number' ? failures : 0,
        openedAt: typeof openedAt === 'number' ? openedAt : 0,
        updatedAt: typeof updatedAt === 'number' ? updatedAt : 0,
    }
}

/** 读熔断状态：30 秒进程内缓存 */
async function readCircuit(id: string): Promise<CircuitRecord | null> {
    const cached = cache.read(id)
    if (cached.hit) {
        return cached.fresh
    }
    const raw = await getDoc(COLLECTIONS.circuits, id)
    const record = raw === null ? null : toCircuitRecord(raw, id)
    cache.set(id, record)
    return record
}

/** 失效缓存：状态刚变化，下一次读取必须回源 */
function invalidate(id: string): void {
    cache.invalidate(id)
}

/**
 * 熔断断言：账号级与动作级各判一次。
 * 打开且未到期 → 503；已到期 → CAS 抢占探测权，抢到的那个请求放行，其余仍 503。
 */
export async function assertCircuitClosed(account: string, actionName: string): Promise<void> {
    const ids = [toCircuitId(account, ACCOUNT_SCOPE), toCircuitId(account, actionName)]
    for (const id of ids) {
        const record = await readCircuit(id)
        if (record === null) {
            continue
        }
        const now = Date.now()
        if (record.state === 'open') {
            // until 为 0 表示仅记账、尚未熔断
            if (record.until === 0) {
                continue
            }
            if (record.until > now) {
                throw circuitOpen(Math.ceil((record.until - now) / 1000))
            }
        } else if (now - record.updatedAt < PROBE_TIMEOUT_MS) {
            // 已有请求在探测，其余继续 503；探测请求被回收时按超时放行重新抢占
            throw circuitOpen(5)
        }
        const isProbeGranted = await updateWhere(
            COLLECTIONS.circuits,
            { _id: id, state: record.state, updatedAt: record.updatedAt },
            { state: 'probing', updatedAt: now },
        )
        invalidate(id)
        if (isProbeGranted !== 1) {
            throw circuitOpen(5)
        }
        return
    }
}

/** 一次调用成功：清除该账号的动作级与账号级熔断状态 */
export async function recordCircuitSuccess(account: string, actionName: string): Promise<void> {
    const ids = [toCircuitId(account, ACCOUNT_SCOPE), toCircuitId(account, actionName)]
    for (const id of ids) {
        const exists = await readCircuit(id)
        invalidate(id)
        if (exists === null) {
            continue
        }
        await removeDoc(COLLECTIONS.circuits, id)
    }
}

/** 打开熔断：写入状态，跨实例可见 */
async function openCircuit(id: string, durationMs: number, failures: number): Promise<void> {
    const now = Date.now()
    await setDoc(COLLECTIONS.circuits, id, {
        state: 'open',
        until: now + durationMs,
        failures,
        openedAt: now,
        updatedAt: now,
    })
    invalidate(id)
}

/** 只累计失败次数而不熔断：`until` 保持 0，判定时视为「未熔断」 */
async function writeFailureCount(id: string, failures: number): Promise<void> {
    const now = Date.now()
    await setDoc(COLLECTIONS.circuits, id, {
        state: 'open',
        until: 0,
        failures,
        openedAt: 0,
        updatedAt: now,
    })
    invalidate(id)
}

/**
 * 一次调用失败：按错误码分类熔断范围与时长。
 * - 40164：账号全部动作，60 秒（出口 IP 或白名单出问题，需告警）
 * - 45009 / 45011：账号该动作，按 retryAfter 或 1 小时
 * - 48001：该账号该动作，1 小时（等人工开通，但保持重探）
 * - 网络错误连续 5 次：账号级，30 秒
 */
export async function recordCircuitFailure(
    account: string,
    actionName: string,
    errcode: number | null,
    delivery: DeliveryState,
): Promise<void> {
    if (errcode === 40164) {
        await openCircuit(toCircuitId(account, ACCOUNT_SCOPE), IP_BLOCK_CIRCUIT_MS, 1)
        return
    }
    if (errcode === 45009 || errcode === 45011) {
        await openCircuit(toCircuitId(account, actionName), QUOTA_CIRCUIT_MS, 1)
        return
    }
    if (errcode === 48001) {
        await openCircuit(toCircuitId(account, actionName), PERMISSION_CIRCUIT_MS, 1)
        return
    }
    if (errcode === null && (delivery === 'notDelivered' || delivery === 'uncertain')) {
        const accountCircuitId = toCircuitId(account, ACCOUNT_SCOPE)
        const current = await readCircuit(accountCircuitId)
        const isAlreadyOpen = current !== null && (current.state === 'probing' || current.until > Date.now())
        const failures = (current?.failures ?? 0) + 1
        // 探测失败即重新计时；平时累计到阈值才熔断
        if (isAlreadyOpen || failures >= NETWORK_FAILURE_THRESHOLD) {
            await openCircuit(accountCircuitId, NETWORK_FAILURE_CIRCUIT_MS, failures)
            return
        }
        await writeFailureCount(accountCircuitId, failures)
    }
}
