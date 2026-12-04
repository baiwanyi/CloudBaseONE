/**
 * 实例内令牌桶限流器：按键维护 QPS/burst 令牌，容量打满淘汰最早键。
 * 复用约定：容量常量与淘汰动作复用 bounded-table，超限错误由调用方注入，本模块只做令牌计算。
 * 关键约束：状态仅在实例内存，多实例上限按实例数放大；键容量有上限防随机键撑爆；
 * qps 或 burst 非正数首次调用即拒绝；时钟回拨时不补充令牌，避免 tokens 变负后长期拒绝该 key。
 */

import { DEFAULT_MAX_ENTRIES, evictOldestEntry, upsertLruEntry } from '../bounded-table'

/** 单个桶状态 */
interface BucketState {
    readonly tokens: number
    readonly lastRefillAt: number
}

/** 令牌桶选项 */
export interface RateLimiterOptions {
    /** 键容量上限，缺省与窗口计数器一致 */
    readonly maxEntries?: number
    /** 超限错误构造器：参数为建议重试秒数 */
    readonly limited: (retryAfterSeconds: number) => Error
}

/** 令牌桶能力 */
export interface RateLimiter {
    /** 消费一枚令牌：不足时抛注入的错误 */
    readonly take: (key: string, qps: number, burst: number) => void
    /** 清空全部桶：仅供测试重置实例内状态 */
    readonly reset: () => void
}

/** 创建实例令牌桶 */
export function createRateLimiter(options: RateLimiterOptions): RateLimiter {
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    const buckets = new Map<string, BucketState>()

    return {
        take(key: string, qps: number, burst: number): void {
            if (!(qps > 0) || !(burst >= 1)) {
                throw options.limited(1)
            }
            const now = Date.now()
            const current = buckets.get(key)
            if (current === undefined) {
                if (buckets.size >= maxEntries) {
                    evictOldestEntry(buckets)
                }
                buckets.set(key, { tokens: Math.max(burst - 1, 0), lastRefillAt: now })
                return
            }
            const elapsedMs = now - current.lastRefillAt
            // 时钟回拨时不补充令牌，避免 tokens 变负后该 key 被长期拒绝
            const refilled = elapsedMs < 0
                ? current.tokens
                : Math.min(burst, current.tokens + (elapsedMs * qps) / 1000)
            if (refilled < 1) {
                upsertLruEntry(buckets, key, { tokens: refilled, lastRefillAt: now })
                throw options.limited(1)
            }
            upsertLruEntry(buckets, key, { tokens: refilled - 1, lastRefillAt: now })
        },
        reset(): void {
            buckets.clear()
        },
    }
}
