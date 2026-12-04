/**
 * 通用熔断器：跨实例状态落库、半开探测权 CAS 抢占与失败累计，状态经注入存储适配器读写。
 * 复用约定：主键派生、TTL 缓存、错误分类与错误构造由调用方注入；本模块只编排熔断状态机，
 * 不绑定具体错误码、业务集合或 SDK，也不决定何种错误算上游失败。
 * 关键约束：状态必须落库，保证多实例一致；到期只放行一个探测请求，避免恢复瞬间被压垮；
 * 失败累计达到阈值才打开，首次写入用原子 insert 避免并发丢计数，错误分类由调用方传入。
 */

import { createTtlCache } from '../cache/ttl-cache'

/** 熔断状态：closed 表示失败已累计但未达阈值，不拦截任何请求 */
export type CircuitState = 'closed' | 'open' | 'probing'

/** 熔断记录 */
export interface CircuitRecord {
    readonly state: CircuitState
    readonly until: number
    readonly failures: number
    readonly openedAt: number
    readonly updatedAt: number
}

/** 熔断存储适配器 */
export interface CircuitStore {
    readonly get: (id: string) => Promise<Record<string, unknown> | null>
    readonly set: (id: string, value: Record<string, unknown>) => Promise<void>
    /** 不存在则创建并返回 true，已存在返回 false（首次失败并发建初值时用） */
    readonly insert: (id: string, value: Record<string, unknown>) => Promise<boolean>
    readonly updateWhere: (id: string, condition: Record<string, unknown>, value: Record<string, unknown>) => Promise<number>
    readonly remove: (id: string) => Promise<number>
}

/** 失败分类：由业务决定某次失败是否计入熔断 */
export type CircuitFailureKind = 'permission' | 'quota' | 'network' | 'business'

/** 熔断工厂选项 */
export interface CircuitBreakerOptions {
    readonly store: CircuitStore
    /** 状态缓存 TTL */
    readonly cacheTtlMs: number
    /** 主键派生：业务传入作用域标识 */
    readonly recordId: (scope: string) => string
    /** 各类型失败对应的打开时长；返回 null 表示不熔断 */
    readonly openDurationMs: (kind: CircuitFailureKind, errcode: number | null) => number | null
    /** 网络错误连续失败阈值 */
    readonly networkFailureThreshold: number
    /** 网络错误打开时长 */
    readonly networkFailureMs: number
    /** 半开探测超时后视为失败 */
    readonly probeTimeoutMs: number
    /** 熔断中错误构造器：参数为重试秒数 */
    readonly circuitOpen: (retryAfterSeconds: number) => Error
}

/** 熔断能力 */
export interface CircuitBreaker {
    readonly assertClosed: (scopes: readonly string[]) => Promise<void>
    readonly success: (scopes: readonly string[]) => Promise<void>
    readonly failure: (scopes: readonly string[], errcode: number | null, kind: CircuitFailureKind) => Promise<void>
    readonly reset: () => void
}

/** 收窄熔断记录 */
function toRecord(raw: Record<string, unknown>): CircuitRecord {
    const state = raw['state']
    const until = raw['until']
    const failures = raw['failures']
    const openedAt = raw['openedAt']
    const updatedAt = raw['updatedAt']
    return {
        state: state === 'probing' ? 'probing' : state === 'closed' ? 'closed' : 'open',
        until: typeof until === 'number' ? until : 0,
        failures: typeof failures === 'number' ? failures : 0,
        openedAt: typeof openedAt === 'number' ? openedAt : 0,
        updatedAt: typeof updatedAt === 'number' ? updatedAt : 0,
    }
}

/** 创建熔断器 */
export function createCircuitBreaker(options: CircuitBreakerOptions): CircuitBreaker {
    const cache = createTtlCache<CircuitRecord | null>(options.cacheTtlMs)

    async function read(id: string): Promise<CircuitRecord | null> {
        const cached = cache.read(id)
        if (cached.hit) {
            return cached.fresh
        }
        const raw = await options.store.get(id)
        const record = raw === null ? null : toRecord(raw)
        cache.set(id, record)
        return record
    }

    /** 熔断判定必须回源：本地 TTL 缓存会让跨实例的 open/probing 在 TTL 内被绕过 */
    async function readFresh(id: string): Promise<CircuitRecord | null> {
        const raw = await options.store.get(id)
        const record = raw === null ? null : toRecord(raw)
        cache.set(id, record)
        return record
    }

    /** 抢占半开探测权：CAS 失败视为熔断中，成功则刷新探测截止时间 */
    async function claimProbe(
        id: string,
        condition: Record<string, unknown>,
        now: number,
        retryAfterSeconds: number,
    ): Promise<void> {
        const claimed = await options.store.updateWhere(
            id,
            condition,
            { state: 'probing', until: now + options.probeTimeoutMs, updatedAt: now },
        )
        if (claimed === 0) {
            throw options.circuitOpen(retryAfterSeconds)
        }
        cache.invalidate(id)
    }

    async function assertClosed(scopes: readonly string[]): Promise<void> {
        const now = Date.now()
        for (const scope of scopes) {
            const id = options.recordId(scope)
            const record = await readFresh(id)
            if (record === null) {
                continue
            }
            if (record.state === 'open' && record.until > now) {
                throw options.circuitOpen(Math.ceil((record.until - now) / 1000))
            }
            if (record.state === 'probing') {
                if (record.until > now) {
                    throw options.circuitOpen(Math.ceil((record.until - now) / 1000))
                }
                // 只有抢到探测权的请求放行，其余仍视为熔断中
                await claimProbe(
                    id,
                    { state: 'probing', until: record.until },
                    now,
                    Math.ceil(options.probeTimeoutMs / 1000),
                )
                // 抢到探测权只针对当前 scope，剩余 scope 仍须逐一检查
                continue
            }
            if (record.state === 'open' && record.until <= now) {
                await claimProbe(
                    id,
                    { state: 'open', until: record.until },
                    now,
                    Math.ceil(options.probeTimeoutMs / 1000),
                )
                // 转为探测态后继续检查剩余作用域
                continue
            }
        }
    }

    async function success(scopes: readonly string[]): Promise<void> {
        for (const scope of scopes) {
            const id = options.recordId(scope)
            // 正常路径大多没有记录：先读缓存判断，只有确实存在熔断记录时才写库删除
            const record = await read(id)
            if (record === null) {
                continue
            }
            await options.store.remove(id)
            cache.invalidate(id)
        }
    }

    async function failure(
        scopes: readonly string[],
        errcode: number | null,
        kind: CircuitFailureKind,
    ): Promise<void> {
        const now = Date.now()
        const duration = kind === 'network' ? options.networkFailureMs : options.openDurationMs(kind, errcode)
        if (duration === null) {
            return
        }
        for (const scope of scopes) {
            const id = options.recordId(scope)
            // CAS 重试：以读到的 failures 为条件写回，并发失败时重读再试，避免丢计数
            for (let attempt = 0; attempt < 3; attempt += 1) {
                const record = await read(id)
                const currentFailures = record?.failures ?? 0
                const failures = kind === 'network' ? currentFailures + 1 : 0
                const isOpening = !(kind === 'network' && failures < options.networkFailureThreshold)
                const value = isOpening
                    ? { state: 'open', until: now + duration, failures, openedAt: now, updatedAt: now }
                    : { state: 'closed', until: 0, failures, openedAt: record?.openedAt ?? 0, updatedAt: now }
                // 记录不存在时用 insert 原子建初值；并发下只有创建成功者退出，其余重读后走 CAS
                if (record === null) {
                    if (await options.store.insert(id, value)) {
                        cache.invalidate(id)
                        break
                    }
                    continue
                }
                const isWritten = await options.store.updateWhere(id, { failures: currentFailures }, value)
                if (isWritten === 1) {
                    cache.invalidate(id)
                    break
                }
            }
        }
    }

    return {
        assertClosed,
        success,
        failure,
        reset: (): void => {
            cache.clear()
        },
    }
}
