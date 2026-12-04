/**
 * 设备日配额闸门：把设备档案的 dailyQuota 接到中间件的配额状态机，计数落在 cb_quotas。
 * 复用约定：配额状态机与 QPS 令牌桶都来自 middleware，本文件只绑定日窗口、档位映射、文案与集合；
 * 存储复用 lib/store 的条件自增与条件自减原语，使判限扣减与失败回滚各在一条语句内完成。
 * 关键约束：按调用次数计费（失败重试同样计入，避免用错误绕过额度）；
 * 未登记的动作按最严档位 write 计，新增端点不会成为绕过口；
 * 配额耗尽返回 429 并给出到次日零点的等待秒数，窗口按 UTC 日切分以避免实例时区差异。
 */
import { CLOUDBASE_COLLECTIONS } from './constants'
import { guardClientRate } from './ipGuard'
import { TIER_LABELS, tierOfAction, type QuotaTierName } from './quotaTiers'
import { getStore } from './store'
import type { ClientRecord } from '../../../packages/device-auth/src'
import { rateLimited } from '../../../packages/device-auth/src/errors'
import { createQuotaManager, type QuotaStore } from '../../../packages/runtime/src/middleware'

/** 一天的毫秒数 */
const DAY_MS = 86_400_000

/** 当日零点（UTC）：配额以 UTC 日为窗口 */
function dayStartAt(now: number): number {
    return now - (now % DAY_MS)
}

/** 配额存储适配器：全部读写 cb_quotas */
function createQuotaStore(): QuotaStore {
    const store = getStore()
    const collection = CLOUDBASE_COLLECTIONS.quotas
    return {
        get: (id): Promise<Record<string, unknown> | null> => store.getDoc(collection, id),
        insert: (id, value): Promise<boolean> => store.insertDoc(collection, id, value),
        inc: (id, field, delta, initial): Promise<void> => store.incDoc(collection, id, field, delta, initial),
        incWhereLessThan: (id, field, delta, limit): Promise<number> =>
            store.incWhereLessThan(collection, id, field, delta, limit),
        decIfExists: (id, field): Promise<number> => store.incWhereGt(collection, id, field, -1, 0),
        remove: (id): Promise<number> => store.removeDoc(collection, id),
    }
}

/**
 * 消费一次配额：超限抛 429。
 * 配额按调用次数计费，因此不返回回滚句柄——成功与失败都占用额度。
 * @param client 已通过验签的设备档案
 * @param action 已归一的动作名
 */
async function consumeQuota(client: ClientRecord, action: string): Promise<void> {
    const tier = tierOfAction(action)
    const manager = createQuotaManager<QuotaTierName>({
        store: createQuotaStore(),
        limits: client.dailyQuota,
        scarceTiers: [],
        quotaId: (quotaTier, now): string => `quota:${client._id}:${quotaTier}:${String(dayStartAt(now))}`,
        reserveId: (quotaTier, key, now): string =>
            `reserve:${client._id}:${quotaTier}:${key}:${String(dayStartAt(now))}`,
        nextDayExpiry: (now): number => dayStartAt(now) + DAY_MS,
        secondsUntilNextDay: (now): number => Math.ceil((dayStartAt(now) + DAY_MS - now) / 1000),
        limited: (retryAfterSeconds, message): Error => rateLimited(retryAfterSeconds, message),
        noQuotaMessage: (quotaTier): string =>
            `该设备今日${TIER_LABELS[quotaTier]}配额已用尽，请明日再试`,
    })
    await manager.consume(tier, null)
}

/**
 * 设备访问闸门：先按 qps/burst 限流（实例内存），再按日配额扣减（落库）。
 * @param client 已通过验签的设备档案
 * @param action 已归一的动作名，用于确定配额档位
 */
export async function guardDeviceAccess(client: ClientRecord, action: string): Promise<void> {
    await guardClientRate(client)
    await consumeQuota(client, action)
}
