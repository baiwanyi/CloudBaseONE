/**
 * 实例内令牌桶限流器：按键维护 QPS/burst 令牌，容量打满淘汰最早键。
 * 复用约定：容量常量与淘汰动作复用 bounded-table；超限错误由调用方注入，
 * 本模块只做令牌计算与抛错，不绑定任何业务身份或错误码。
 * 关键约束：限流状态只在实例内存，多实例时总上限约为「实例数 × 单实例 QPS」；
 * 键容量必须有上限，否则攻击者可用海量随机键撑爆实例内存；qps 或 burst 非正数表示禁止，
 * 首次建桶前即拒绝，不能因「首次不检查」而放行一个请求。
 */

import { DEFAULT_MAX_ENTRIES, evictOldestEntry } from '../bounded-table'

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
            const refilled = Math.min(burst, current.tokens + (elapsedMs * qps) / 1000)
            // 先删后插刷新 LRU 顺序，避免活跃桶被新键挤掉
            buckets.delete(key)
            if (refilled < 1) {
                buckets.set(key, { tokens: refilled, lastRefillAt: now })
                throw options.limited(1)
            }
            buckets.set(key, { tokens: refilled - 1, lastRefillAt: now })
        },
        reset(): void {
            buckets.clear()
        },
    }
}
