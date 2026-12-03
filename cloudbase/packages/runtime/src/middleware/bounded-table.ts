/**
 * 有界映射表：共享容量上限与最早条目淘汰语义。
 * 复用约定：TTL 缓存与滑动窗口各自维护条目结构，只复用容量常量与淘汰动作。
 * 关键约束：淘汰只删除最早插入的键；是否满与过期条目清理由调用方按自身语义判断。
 */

/** 实例映射表默认容量上限 */
export const DEFAULT_MAX_ENTRIES = 10_000

/** 淘汰最早插入的条目 */
export function evictOldestEntry<T>(table: Map<string, T>): void {
    const oldest = table.keys().next()
    if (!oldest.done) table.delete(oldest.value)
}
