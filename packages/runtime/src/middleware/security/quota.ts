/**
 * 通用分布式配额：按档位日额度计数、稀缺档预留与失败回滚，状态全部经注入的存储适配器读写。
 * 复用约定：档位取值、条件自增与条件自减由调用方注入，本模块只编排配额状态机；
 * 主键派生、时间窗口与错误构造由调用方传入，不绑定任何具体业务集合、档位名或错误码。
 * 关键约束：所有档位统一用条件自增原子判限；回滚用条件自减，文档不存在或计数为 0 时不改动，
 * 避免 TTL 边界重建文档后减出负计数导致超发；稀缺档走「预留 → 执行 → 回滚」，
 * 回滚句柄捕获原主键，跨日调用也能定位到同一份计数文档。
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
    /** 条件自减：仅当文档存在且 field > 0 时减 1，返回 1 表示成功；不创建文档 */
    readonly decIfExists: (id: string, field: string) => Promise<number>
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

/** 配额占用句柄：回滚闭包捕获原配额主键，跨日调用也能定位到同一文档 */
export interface QuotaClaim {
    readonly release: () => Promise<void>
}

/** 配额能力 */
export interface QuotaManager<TTier extends string = QuotaTier> {
    readonly consume: (tier: TTier, idempotencyKey: string | null) => Promise<QuotaClaim>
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

    /** 原子回滚一次扣减：文档不存在或计数为 0 时不创建、不减负，避免 TTL 边界超发 */
    async function rollback(id: string): Promise<void> {
        await store.decIfExists(id, 'count')
    }

    /** 稀缺档预留：预留失败一律回滚主计数，避免请求失败却占用额度 */
    async function reserveScarceQuota(
        tier: TTier,
        id: string,
        idempotencyKey: string,
        now: number,
        expiry: number,
    ): Promise<QuotaClaim> {
        const reserveId = options.reserveId(tier, idempotencyKey, now)
        let isReserved: boolean
        try {
            isReserved = await store.insert(reserveId, {
                tier,
                quotaId: id,
                idempotencyKey,
                expireAt: expiry,
                createdAt: now,
            })
        } catch {
            await rollback(id)
            throw options.limited(options.secondsUntilNextDay(now), options.noQuotaMessage(tier))
        }
        if (!isReserved) {
            await rollback(id)
            throw options.limited(options.secondsUntilNextDay(now), options.noQuotaMessage(tier))
        }
        return {
            release: async (): Promise<void> => {
                // remove 返回 1 表示预留记录仍在，只有首次释放才回滚主计数
                const isRemoved = await store.remove(reserveId)
                if (isRemoved === 1) {
                    await rollback(id)
                }
            },
        }
    }

    async function consume(tier: TTier, idempotencyKey: string | null): Promise<QuotaClaim> {
        const limit = options.limits[tier]
        // 未登记档位一律拒绝：undefined <= 0 为 false，若放行会让未知档位绕过限额
        if (!Number.isFinite(limit) || limit <= 0) {
            throw options.limited(options.secondsUntilNextDay(Date.now()), options.noQuotaMessage(tier))
        }
        const now = Date.now()
        const id = options.quotaId(tier, now)
        const expiry = options.nextDayExpiry(now)

        // 主计数文档先建零值，再用条件自增完成「判限 + 扣减」；先自增后回读会超发
        await store.insert(id, { count: 0, expireAt: expiry })
        const isCounted = (await store.incWhereLessThan(id, 'count', 1, limit)) === 1
        if (!isCounted) {
            throw options.limited(options.secondsUntilNextDay(now), options.noQuotaMessage(tier))
        }

        if (!scarceTiers.has(tier)) {
            // 闭包级幂等：同一句柄在成功与 finally 各释放一次时只回滚一次
            let isReleased = false
            return {
                release: async (): Promise<void> => {
                    if (isReleased) return
                    isReleased = true
                    await rollback(id)
                },
            }
        }
        if (idempotencyKey === null) {
            // 稀缺档需要幂等键才能回滚：缺键时退回刚扣的额度再报错，避免额度被白吃
            await rollback(id)
            throw options.limited(options.secondsUntilNextDay(now), options.noQuotaMessage(tier))
        }
        return reserveScarceQuota(tier, id, idempotencyKey, now, expiry)
    }

    return {
        consume,
        readCount: (tier: TTier): Promise<number> => readCount(options.quotaId(tier, Date.now())),
    }
}
