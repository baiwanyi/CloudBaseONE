/**
 * 实例内固定窗口计数器：按 key 累计一个时间窗内的命中次数，窗口到期后重置。
 * 复用约定：限流、签名失败计数、IP 阶梯封禁共用同一实现——它们都是「同一 key 在窗口内
 * 命中几次」的判定，只在窗口长度与阈值上不同；容量上限与淘汰策略由本模块统一承担。
 * 关键约束：计数只在实例内存，多实例时全局上限约为「实例数 × 单实例阈值」；
 * 每键只存一个计数而非时间戳数组，避免单 key 高频打点造成无界内存与 O(n²) 过滤；
 * 命中已有键时刷新 LRU 顺序，防止攻击者用新键挤掉自己的计数桶。
 */

import { DEFAULT_MAX_ENTRIES, evictOldestEntry } from '../bounded-table'

/** 单个键的窗口状态：只存计数与窗口起点 */
interface WindowEntry {
    count: number
    windowStart: number
    windowMs: number
}

/** 窗口计数器选项 */
export interface WindowCounterOptions {
    /** 键容量上限，缺省 10000 */
    readonly maxEntries?: number
}

/** 窗口计数器 */
export interface WindowCounter {
    /** 打点并返回当前窗口内的累计次数：窗口已过期时重置为 1 */
    bump(key: string, windowMs: number): number
    /** 清空单个键：鉴权成功后清除历史失败，避免累积误锁 */
    reset(key: string): void
    /** 清空全部键：仅供测试重置实例内状态 */
    clear(): void
}

/** 创建窗口计数器 */
export function createWindowCounter(options: WindowCounterOptions = {}): WindowCounter {
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    const table = new Map<string, WindowEntry>()

    return {
        bump(key: string, windowMs: number): number {
            const now = Date.now()
            const existing = table.get(key)
            if (existing !== undefined) {
                // 窗口长度变化时立即重置，避免不同语义的计数混用
                const isExpired = existing.windowMs !== windowMs || now < existing.windowStart || now - existing.windowStart >= windowMs
                if (isExpired) {
                    existing.count = 1
                    existing.windowStart = now
                    existing.windowMs = windowMs
                } else {
                    existing.count += 1
                }
                // 命中即上移到 Map 末尾，使淘汰顺序反映真实活跃度
                table.delete(key)
                table.set(key, existing)
                return existing.count
            }

            if (table.size >= maxEntries) {
                // 过期条目已不参与计数，先清理它们，避免死数据挤掉正在累计的键
                for (const [entryKey, entry] of table) {
                    if (now - entry.windowStart >= entry.windowMs) {
                        table.delete(entryKey)
                    }
                }
                if (table.size >= maxEntries) {
                    evictOldestEntry(table)
                }
            }
            table.set(key, { count: 1, windowStart: now, windowMs })
            return 1
        },
        reset(key: string): void {
            table.delete(key)
        },
        clear(): void {
            table.clear()
        },
    }
}
