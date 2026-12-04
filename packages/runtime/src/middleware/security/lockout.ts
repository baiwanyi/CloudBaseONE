/**
 * 实例内锁定表：按类别与来源标识记录阶梯锁定截止时间，容量打满淘汰最早键。
 * 复用约定：不落库的轻量限流（配对入口、签名失败）共用本表维护锁定状态，
 * 窗口计数由调用方用 createWindowCounter 自行累计，错误构造由调用方注入；
 * 容量常量与淘汰动作复用 bounded-table，与 TTL 缓存、窗口计数保持同一口径。
 * 关键约束：锁定状态只在实例内存，多实例按实例数放大；来源标识只存摘要或网关注入值，
 * 不写日志、不回显明文；本模块不读取任何请求头。
 */

import { DEFAULT_MAX_ENTRIES, evictOldestEntry } from '../bounded-table'

/** 锁定表选项 */
export interface LockoutTableOptions {
    /** 键容量上限，缺省与窗口计数器一致 */
    readonly maxEntries?: number
}

/** 实例锁定表 */
export interface LockoutTable {
    /** 读取锁定截止时间：未锁定返回 null */
    readonly lockedUntil: (key: string) => number | null
    /** 设置锁定：已过期的旧锁会被覆盖，容量打满淘汰最早键 */
    readonly lock: (key: string, lockedUntil: number) => void
    /** 清空全部键：仅供测试重置实例内状态 */
    readonly clear: () => void
}

/** 创建实例锁定表 */
export function createLockoutTable(options: LockoutTableOptions = {}): LockoutTable {
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    const table = new Map<string, number>()

    return {
        lockedUntil(key: string): number | null {
            const value = table.get(key)
            if (value === undefined || value <= Date.now()) {
                return null
            }
            return value
        },
        lock(key: string, lockedUntil: number): void {
            if (!table.has(key) && table.size >= maxEntries) {
                // 已过期的锁不再有保护作用，先清理它们，避免死数据挤掉仍在锁定期内的键
                const now = Date.now()
                for (const [entryKey, until] of table) {
                    if (until <= now) {
                        table.delete(entryKey)
                    }
                }
                if (table.size >= maxEntries) {
                    evictOldestEntry(table)
                }
            }
            // 先删后插：已存在的键也要刷新到 Map 末尾，避免过期锁长期停在淘汰前沿
            table.delete(key)
            table.set(key, lockedUntil)
        },
        clear(): void {
            table.clear()
        },
    }
}
