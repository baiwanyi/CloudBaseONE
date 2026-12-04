/**
 * 分布式准入窗口：把「判限 + 计数」压进一次条件自增，跨实例共享同一上限。
 * 复用约定：存储原语取自 lib/store（incWhereLessThan 为条件自增），集合名取自 lib/constants；
 * 阈值、窗口与业务键由调用方传入，本模块不感知业务语义与错误文案。
 * 关键约束：必须先写入零值文档再条件自增——文档缺失时条件自增会静默放过；
 * 窗口片键含时间片，跨窗口自然换键，正确性不依赖清理任务；
 * 放行与拒绝只看受影响行数，不看自增后的计数值。
 */
import { CLOUDBASE_COLLECTIONS } from './constants'

/** 窗口计数所需的最小存储契约：只依赖建零值文档与条件自增 */
export interface WindowLimitStore {
    readonly insertDoc: (collection: string, id: string, value: Record<string, unknown>) => Promise<boolean>
    readonly incWhereLessThan: (
        collection: string,
        id: string,
        field: string,
        delta: number,
        limit: number,
    ) => Promise<number>
}

/** 固定窗口计数：返回 true 表示本次调用在额度内 */
export async function consumeWindow(
    store: WindowLimitStore,
    bucket: string,
    limit: number,
    windowMs: number,
): Promise<boolean> {
    const now = Date.now()
    const slotStart = now - (now % windowMs)
    const id = `${bucket}:${String(slotStart)}`
    await store.insertDoc(CLOUDBASE_COLLECTIONS.rateLimits, id, { count: 0, expireAt: slotStart + windowMs })
    const updated = await store.incWhereLessThan(CLOUDBASE_COLLECTIONS.rateLimits, id, 'count', 1, limit)
    return updated === 1
}
