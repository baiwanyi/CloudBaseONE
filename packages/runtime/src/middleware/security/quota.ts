/**
 * 通用分布式配额：按档位日额度计数、稀缺档预留与失败回滚，状态全部经注入的存储适配器读写。
 * 复用约定：档位取值、稀缺档集合、原子自增与条件自增由调用方注入，本模块只编排配额状态机；
 * 主键派生、时间窗口与错误构造由调用方传入，不绑定任何具体业务集合、档位名或错误码。
 * 关键约束：一次逻辑请求只扣一次；稀缺档走「预留 → 执行 → 回滚」，
 * 回滚失败只降级记录，不得把配额错误传播为业务失败。
 */

/** 配额档位：具体取值由调用方定义 */
export type QuotaTier = string

/** 配额记录：由存储适配器收窄后返回 */
export interface QuotaCount {
    readonly count: number
}

/** 配额存储适配器：由业务注入 */
export interface QuotaStore {
    readonly get: (id: string) => Promise<Record<string, unknown> | null>
    readonly insert: (id: string, value: Record<string, unknown>) => Promise<boolean>
    readonly inc: (id: string, field: string, delta: number, initial: Record<string, unknown>) => Promise<void>
    readonly incWhereLessThan: (
        id: string,
        field: string,
        delta: number,
        limit: number,
    ) => Promise<number>
    readonly remove: (id: string) => Promise<number>
}

/** 配额工厂选项 */
export interface QuotaOptions<TTier extends string = QuotaTier> {
    readonly store: QuotaStore
    /** 各档日限额：按调用方身份传入 */
    readonly limits: Readonly<Record<TTier, number>>
    /** 稀缺档：需「预留 → 执行 → 回滚」，由调用方按业务语义声明 */
    readonly scarceTiers: readonly TTier[]
    /** 主键派生：由业务注入以绑定身份、档位与日期 */
    readonly quotaId: (tier: TTier, now: number) => string
    /** 预留记录主键派生：稀缺档使用 */
    readonly reserveId: (tier: TTier, idempotencyKey: string, now: number) => string
    /** 记录过期时间：由业务按日窗口计算 */
    readonly nextDayExpiry: (now: number) => number
    /** 重试等待秒数：由业务按日窗口计算 */
    readonly secondsUntilNextDay: (now: number) => number
    /** 超限错误构造器 */
    readonly limited: (retryAfterSeconds: number, message: string) => Error
    /** 无额度文案：按档位生成 */
    readonly noQuotaMessage: (tier: TTier) => string
}

/** 配额能力 */
export interface QuotaManager<TTier extends string = QuotaTier> {
    readonly consume: (tier: TTier, idempotencyKey: string | null) => Promise<void>
    readonly release: (tier: TTier, idempotencyKey: string | null) => Promise<void>
    readonly readCount: (tier: TTier) => Promise<number>
}

/** 创建配额管理器 */
export function createQuotaManager<TTier extends string = QuotaTier>(
    options: QuotaOptions<TTier>,
): QuotaManager<TTier> {
    const { store } = options
    const scarceTiers = new Set<string>(options.scarceTiers)

    async function readCount(id: string): Promise<number> {
        const raw = await store.get(id)
        if (raw === null) {
            return 0
        }
        const count = raw['count']
        return typeof count === 'number' ? count : 0
    }

    async function consume(tier: TTier, idempotencyKey: string | null): Promise<void> {
        const limit = options.limits[tier]
        if (limit <= 0) {
            throw options.limited(options.secondsUntilNextDay(Date.now()), options.noQuotaMessage(tier))
        }
        const now = Date.now()
        const id = options.quotaId(tier, now)
        const expiry = options.nextDayExpiry(now)

        if (!scarceTiers.has(tier)) {
            await store.inc(id, 'count', 1, { count: 0, expireAt: expiry })
            const count = await readCount(id)
            if (count > limit) {
                throw options.limited(options.secondsUntilNextDay(now), options.noQuotaMessage(tier))
            }
            return
        }

        // 稀缺档：幂等键缺失时不消耗，由上层归一化幂等键保证
        if (idempotencyKey === null) {
            throw options.limited(options.secondsUntilNextDay(now), options.noQuotaMessage(tier))
        }
        // 先确保主计数文档存在（初值 0），再用条件自增完成判限与扣减
        await store.insert(id, { count: 0, expireAt: expiry })
        const isCounted = (await store.incWhereLessThan(id, 'count', 1, limit)) === 1
        if (!isCounted) {
            throw options.limited(options.secondsUntilNextDay(now), options.noQuotaMessage(tier))
        }
        const reserveId = options.reserveId(tier, idempotencyKey, now)
        const isReserved = await store.insert(reserveId, {
            tier,
            idempotencyKey,
            expireAt: expiry,
            createdAt: now,
        })
        if (!isReserved) {
            // 同键并发：回滚刚才的原子扣减，避免重复占用额度
            await store.inc(id, 'count', -1, { count: 0, expireAt: expiry })
            throw options.limited(options.secondsUntilNextDay(now), options.noQuotaMessage(tier))
        }
    }

    async function release(tier: TTier, idempotencyKey: string | null): Promise<void> {
        if (!scarceTiers.has(tier) || idempotencyKey === null) {
            return
        }
        const now = Date.now()
        const reserveId = options.reserveId(tier, idempotencyKey, now)
        await store.remove(reserveId)
        await store.inc(options.quotaId(tier, now), 'count', -1, { count: 0, expireAt: options.nextDayExpiry(now) })
    }

    return {
        consume,
        release,
        readCount: (tier: TTier): Promise<number> => readCount(options.quotaId(tier, Date.now())),
    }
}
