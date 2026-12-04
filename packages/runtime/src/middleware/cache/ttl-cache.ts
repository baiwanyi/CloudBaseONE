/**
 * 实例内 TTL 缓存：统一「有效期判定 + 过期保留旧值 + 主动失效 + 容量淘汰」。
 * 复用约定：IP 名单、熔断状态与只读档案缓存共用同一实现，业务只声明 TTL 与缓存值类型；
 * `read` 同时返回 fresh 与 stale，让数据库回源失败时的只读降级有统一入口。
 * 关键约束：命中判定只看有效性，不把 null 值当成未命中（「记录不存在」也可以被缓存）；
 * Map 必须有容量上限，否则攻击者可用海量随机键撑爆实例内存。
 */

import { DEFAULT_MAX_ENTRIES, evictOldestEntry } from '../bounded-table'

/** 缓存读取结果：hit 表示命中且未过期，stale 是保留的最后一次值（即使已过期） */
export interface CacheRead<T> {
    readonly hit: boolean
    readonly fresh: T | null
    readonly stale: T | null
}

/** TTL 缓存选项 */
export interface TtlCacheOptions {
    /** 键容量上限，缺省 10000 */
    readonly maxEntries?: number
}

/** TTL 缓存 */
export interface TtlCache<T> {
    /** 读取缓存：未命中或已过期时 hit=false，但 stale 仍可能保留旧值 */
    read(key: string): CacheRead<T>
    /** 读取或回源：同一键的并发回源合并为一次，避免缓存击穿 */
    getOrLoad(key: string, loader: () => Promise<T>): Promise<T>
    /** 写入值并刷新有效期 */
    set(key: string, value: T): void
    /** 主动使单个键过期但保留值，供降级兜底使用 */
    expire(key: string): void
    /** 使全部键过期但保留值 */
    expireAll(): void
    /** 删除单个键：名单变更、档案失效后调用，下一次读取必须回源 */
    invalidate(key: string): void
    /** 清空全部键：仅供测试重置实例内状态 */
    clear(): void
}

/** 缓存条目 */
interface CacheEntry<T> {
    value: T
    expiresAt: number
}

/** 创建 TTL 缓存：ttlMs 必须为正数，非法值按 0 处理（写入即过期） */
export function createTtlCache<T>(ttlMs: number, options: TtlCacheOptions = {}): TtlCache<T> {
    const configuredMax = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    if (!Number.isSafeInteger(configuredMax) || configuredMax <= 0) {
        throw new Error('TTL 缓存容量必须是正整数')
    }
    const maxEntries = configuredMax
    const effectiveTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 0
    const table = new Map<string, CacheEntry<T>>()
    const inFlight = new Map<string, Promise<T>>()

    /** 写入前按最久未使用淘汰，避免随机键撑爆内存 */
    function ensureCapacity(key: string): void {
        if (table.has(key) || table.size < maxEntries) {
            return
        }
        evictOldestEntry(table)
    }

    return {
        read(key: string): CacheRead<T> {
            const entry = table.get(key)
            if (entry === undefined) {
                return { hit: false, fresh: null, stale: null }
            }
            if (entry.expiresAt > Date.now()) {
                // 读命中即上移到 Map 末尾，使淘汰顺序反映真实使用频率
                table.delete(key)
                table.set(key, entry)
                return { hit: true, fresh: entry.value, stale: entry.value }
            }
            // 过期读也刷新 LRU 顺序，避免热点 key 过期后反被淘汰
            table.delete(key)
            table.set(key, entry)
            return { hit: false, fresh: null, stale: entry.value }
        },
        async getOrLoad(key: string, loader: () => Promise<T>): Promise<T> {
            const cached = this.read(key)
            if (cached.hit && cached.fresh !== null) return cached.fresh
            const pending = inFlight.get(key)
            if (pending !== undefined) return await pending
            const task = loader().then((value) => {
                this.set(key, value)
                return value
            }).finally(() => {
                inFlight.delete(key)
            })
            inFlight.set(key, task)
            return await task
        },
        set(key: string, value: T): void {
            ensureCapacity(key)
            // 先删后插：Map 保持插入顺序，重插即把最近写入的键移到末尾，实现 LRU 淘汰
            table.delete(key)
            table.set(key, { value, expiresAt: Date.now() + effectiveTtl })
        },
        expire(key: string): void {
            const entry = table.get(key)
            if (entry !== undefined) {
                entry.expiresAt = 0
            }
        },
        expireAll(): void {
            for (const entry of table.values()) {
                entry.expiresAt = 0
            }
        },
        invalidate(key: string): void {
            table.delete(key)
        },
        clear(): void {
            table.clear()
        },
    }
}
