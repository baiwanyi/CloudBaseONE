/**
 * 失败锁定存储适配器：把 device-auth 的 LockoutStore 契约映射到统一存储面。
 * 复用约定：读写原语全部取自 lib/store（条件自增、条件更新、主键删除），集合名取自 lib/constants；
 * 关键约束：条件字段由锁定实现生成，适配层不得改写，否则达阈值判定会失效；
 * 集合固定为 cb_lockouts，文档带 expireAt，由清理任务按条件删除回收。
 */
import { CLOUDBASE_COLLECTIONS } from './constants'
import { getStore } from './store'
import type { LockoutStore } from '../../../packages/device-auth/src'

/** 创建失败锁定存储适配器：每次调用取当前存储单例，测试重置后立即生效 */
export function createLockoutStore(): LockoutStore {
    const collection = CLOUDBASE_COLLECTIONS.lockouts
    return {
        get: (id): Promise<Record<string, unknown> | null> => getStore().getDoc(collection, id),
        insert: (id, value): Promise<boolean> => getStore().insertDoc(collection, id, value),
        incWhereLessThan: (id, field, delta, limit): Promise<number> =>
            getStore().incWhereLessThan(collection, id, field, delta, limit),
        updateWhereLt: (id, field, value, patch): Promise<number> =>
            getStore().updateDocWhereLt(collection, id, field, value, patch),
        update: (id, patch): Promise<number> => getStore().updateDoc(collection, id, patch),
        remove: (id): Promise<number> => getStore().removeDoc(collection, id),
    }
}
