/**
 * PG Store 适配器：把命名空间键值能力映射为运行时中间件、设备鉴权与小程序令牌的存储契约。
 * 复用约定：适配器只做命名空间绑定与 expireAt 字段同步，不改变状态机的条件字段与返回值语义；
 * 记录中的 expireAt 为数字时同步写入 expire_at 列，使过期记录自动失效并被批量清理。
 * 关键约束：replaceWhere 以合并写入实现（条件写回会保留原记录字段），不得整体替换导致 TTL 丢失；
 * 条件更新与条件自增由 kv 单条 SQL 完成，适配器不得改成先读后写。
 */
import type { LockoutStore } from '../../../../packages/device-auth/src'
import type { TaskLockStore } from '../../../../packages/runtime/src/core'
import type { CircuitStore, IdempotencyStore, QuotaStore } from '../../../../packages/runtime/src/middleware'
import type { AccessTokenStore } from '../../../../packages/wechat-mini/src'
import type { PgKvStore, PgKvWriteOptions } from './types'

/** 从业务记录中提取 expireAt 作为 TTL 列同步值：未出现该字段时不改动过期时间 */
function expireOptionOf(record: Record<string, unknown>): PgKvWriteOptions | undefined {
    if (!Object.prototype.hasOwnProperty.call(record, 'expireAt')) return undefined
    const raw = record['expireAt']
    if (raw === null) return { expireAt: null }
    if (typeof raw === 'number' && Number.isFinite(raw)) return { expireAt: raw }
    return undefined
}

/** 创建幂等存储适配器：记录带 expireAt 时自动过期 */
export function createPgIdempotencyStore(kv: PgKvStore, namespace: string): IdempotencyStore {
    return {
        get: (id): Promise<Record<string, unknown> | null> => kv.get(namespace, id),
        insert: (id, value): Promise<boolean> => kv.insert(namespace, id, value, expireOptionOf(value)),
        set: async (id, value): Promise<void> => {
            await kv.set(namespace, id, value, expireOptionOf(value))
        },
        replaceWhere: (id, condition, value): Promise<boolean> =>
            kv.replaceWhere(namespace, id, condition, value, expireOptionOf(value)),
    }
}

/** 创建熔断存储适配器：条件字段由熔断器生成，适配层不改写 */
export function createPgCircuitStore(kv: PgKvStore, namespace: string): CircuitStore {
    return {
        get: (id): Promise<Record<string, unknown> | null> => kv.get(namespace, id),
        set: (id, value): Promise<void> => kv.set(namespace, id, value, expireOptionOf(value)),
        insert: (id, value): Promise<boolean> => kv.insert(namespace, id, value, expireOptionOf(value)),
        updateWhere: (id, condition, value): Promise<number> =>
            kv.updateWhere(namespace, id, condition, value, expireOptionOf(value)),
        remove: (id): Promise<number> => kv.remove(namespace, id),
    }
}

/** 创建配额存储适配器：初始记录与写入携带 expireAt 时同步过期列 */
export function createPgQuotaStore(kv: PgKvStore, namespace: string): QuotaStore {
    return {
        get: (id): Promise<Record<string, unknown> | null> => kv.get(namespace, id),
        insert: (id, value): Promise<boolean> => kv.insert(namespace, id, value, expireOptionOf(value)),
        inc: (id, field, delta, initial): Promise<void> =>
            kv.inc(namespace, id, field, delta, initial, expireOptionOf(initial)),
        incWhereLessThan: (id, field, delta, limit): Promise<number> =>
            kv.incWhereLessThan(namespace, id, field, delta, limit),
        decIfExists: (id, field): Promise<number> => kv.decIfExists(namespace, id, field),
        remove: (id): Promise<number> => kv.remove(namespace, id),
    }
}

/** 创建失败锁定存储适配器：窗口与锁定 patch 的 expireAt 同步过期列 */
export function createPgLockoutStore(kv: PgKvStore, namespace: string): LockoutStore {
    return {
        get: (id): Promise<Record<string, unknown> | null> => kv.get(namespace, id),
        insert: (id, value): Promise<boolean> => kv.insert(namespace, id, value, expireOptionOf(value)),
        incWhereLessThan: (id, field, delta, limit): Promise<number> =>
            kv.incWhereLessThan(namespace, id, field, delta, limit),
        updateWhereLt: (id, field, value, patch): Promise<number> =>
            kv.updateWhereLt(namespace, id, field, value, patch, expireOptionOf(patch)),
        update: (id, patch): Promise<number> => kv.update(namespace, id, patch, expireOptionOf(patch)),
        remove: (id): Promise<number> => kv.remove(namespace, id),
    }
}

/** 创建小程序令牌存储适配器：与锁定存储共用条件原语，不额外注入 TTL */
export function createPgAccessTokenStore(kv: PgKvStore, namespace: string): AccessTokenStore {
    return {
        get: (id): Promise<Record<string, unknown> | null> => kv.get(namespace, id),
        insert: (id, value): Promise<boolean> => kv.insert(namespace, id, value, expireOptionOf(value)),
        updateWhereLt: (id, field, value, patch): Promise<number> =>
            kv.updateWhereLt(namespace, id, field, value, patch, expireOptionOf(patch)),
        update: (id, patch): Promise<number> => kv.update(namespace, id, patch, expireOptionOf(patch)),
    }
}

/** 创建定时任务时间片认领存储适配器：过期由 expireAt 列控制，释放按 owner 条件删除 */
export function createPgTaskLockStore(kv: PgKvStore, namespace: string): TaskLockStore {
    return {
        tryAcquire: (id, owner, expiresAt): Promise<boolean> =>
            kv.insert(namespace, id, { owner, expiresAt }, { expireAt: expiresAt }),
        release: async (id, owner): Promise<boolean> =>
            (await kv.removeWhere(namespace, id, { owner })) === 1,
    }
}

/** 固定窗口限流的配置 */
export interface PgWindowLimiterOptions {
    readonly namespace: string
    readonly windowMs: number
    readonly limit: number
    readonly now?: () => number
}

/** 分布式固定窗口限流能力 */
export interface PgWindowLimiter {
    /** 消费一次窗口额度：返回 true 表示在限额内 */
    readonly consume: (key: string) => Promise<boolean>
}

/**
 * 创建分布式固定窗口限流器：窗口片键包含时间片，跨窗口自然换键。
 * 先建零值记录再用条件自增判限，放行与否只看受影响行数，正确性不依赖清理任务。
 */
export function createPgWindowLimiter(kv: PgKvStore, options: PgWindowLimiterOptions): PgWindowLimiter {
    const { namespace, windowMs, limit } = options
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
        throw new Error('windowMs 必须是正数')
    }
    if (!Number.isSafeInteger(limit) || limit <= 0) {
        throw new Error('limit 必须是正整数')
    }
    const clock = options.now ?? ((): number => Date.now())
    return {
        consume: async (key: string): Promise<boolean> => {
            if (key.length === 0) {
                throw new Error('限流键不能为空')
            }
            const now = clock()
            const slotStart = now - (now % windowMs)
            const id = `${key}:${String(slotStart)}`
            await kv.insert(namespace, id, { count: 0 }, { expireAt: slotStart + windowMs })
            const isCounted = await kv.incWhereLessThan(namespace, id, 'count', 1, limit)
            return isCounted === 1
        },
    }
}
