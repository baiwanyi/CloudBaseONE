/**
 * 实例内滑动窗口计数器：按 key 累计固定时间窗内的命中次数，超窗自动重置。
 * 复用约定：限流、签名失败计数、IP 阶梯封禁共用同一实现——它们都是「同一 key 在窗口内
 * 命中几次」的判定，只在窗口长度与阈值上不同；容量上限与淘汰策略由本模块统一承担。
 * 关键约束：计数只在实例内存，多实例时全局上限约为「实例数 × 单实例阈值」；
 * 表必须有容量上限，否则攻击者可用海量随机 key 撑爆实例内存。
 */

/** 默认容量上限：超出后优先清理过期条目，再按最早插入淘汰 */
const DEFAULT_MAX_ENTRIES = 10_000

/** 单个键的窗口状态 */
interface WindowEntry {
    count: number
    windowStart: number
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

/** 取或创建键的窗口状态：容量打满时先清理过期条目，再淘汰最早插入的条目 */
function touchEntry(table: Map<string, WindowEntry>, key: string, maxEntries: number, windowMs: number): WindowEntry {
    const existing = table.get(key)
    if (existing !== undefined) {
        return existing
    }
    const now = Date.now()
    if (table.size >= maxEntries) {
        // 过期条目已不参与计数，先清理它们，避免死数据挤掉正在累计的键
        for (const [entryKey, entry] of table) {
            if (now - entry.windowStart > windowMs) {
                table.delete(entryKey)
            }
        }
        if (table.size >= maxEntries) {
            const oldest = table.keys().next()
            if (!oldest.done) {
                table.delete(oldest.value)
            }
        }
    }
    const created: WindowEntry = { count: 0, windowStart: now }
    table.set(key, created)
    return created
}

/** 创建窗口计数器 */
export function createWindowCounter(options: WindowCounterOptions = {}): WindowCounter {
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    const table = new Map<string, WindowEntry>()

    return {
        bump(key: string, windowMs: number): number {
            const entry = touchEntry(table, key, maxEntries, windowMs)
            const now = Date.now()
            if (now - entry.windowStart > windowMs) {
                entry.count = 1
                entry.windowStart = now
                return 1
            }
            entry.count += 1
            return entry.count
        },
        reset(key: string): void {
            table.delete(key)
        },
        clear(): void {
            table.clear()
        },
    }
}
