/**
 * 熔断存储适配器：把 middleware 的 CircuitStore 契约映射到统一存储面。
 * 复用约定：读写原语取自 lib/store（updateWhere 返回受影响行数，可直接作为半开探测的 CAS 结果），
 * 集合名取自 lib/constants；每次调用取当前存储单例，测试重置后立即生效。
 * 关键约束：条件由熔断器生成（state + until），适配层只补齐主键、不得改写条件字段，
 * 否则半开探测的抢占会退化为无条件更新，多实例会同时放行探测请求。
 */
import { CLOUDBASE_COLLECTIONS } from './constants'
import { getStore } from './store'
import type { CircuitStore } from '../../../packages/runtime/src/middleware'

/** 创建熔断存储适配器 */
export function createCircuitStore(): CircuitStore {
    const collection = CLOUDBASE_COLLECTIONS.circuits
    return {
        get: (id): Promise<Record<string, unknown> | null> => getStore().getDoc(collection, id),
        set: (id, value): Promise<void> => getStore().setDoc(collection, id, value),
        insert: (id, value): Promise<boolean> => getStore().insertDoc(collection, id, value),
        updateWhere: (id, condition, value): Promise<number> =>
            getStore().updateWhere(collection, { _id: id, ...condition }, value),
        remove: (id): Promise<number> => getStore().removeDoc(collection, id),
    }
}
