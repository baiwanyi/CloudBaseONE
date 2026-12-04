/**
 * 有界映射表：共享容量上限、最早条目淘汰与 LRU 顺序刷新。
 * 复用约定：TTL 缓存、窗口计数与锁定表各自维护条目结构，只复用容量常量、淘汰动作与顺序刷新。
 * 关键约束：淘汰只删除最早插入的键；是否满与过期条目清理由调用方按自身语义判断。
 */

/** 实例映射表默认容量上限 */
export const DEFAULT_MAX_ENTRIES = 10_000

/** 淘汰最早插入的条目 */
export function evictOldestEntry<T>(table: Map<string, T>): void {
    const oldest = table.keys().next()
    if (!oldest.done) table.delete(oldest.value)
}

/** 删旧键后重插新值，使该键移到 Map 末尾以刷新 LRU 顺序 */
export function upsertLruEntry<T>(table: Map<string, T>, key: string, value: T): void {
    table.delete(key)
    table.set(key, value)
}
