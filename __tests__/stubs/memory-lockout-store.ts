/**
 * 内存失败锁定存储：与生产适配器同契约，用于单测断言跨实例共享、窗口重置与达阈值锁定。
 * 复用约定：只实现 LockoutStore 契约（建零值、条件自增、条件更新、无条件更新、删除）；
 * 关键约束：多个 createFailureLockout 实例共享同一份 Map 即代表多个云函数实例，
 * 数据必须存放在 Map 内而非实例内，否则跨实例语义无从验证。
 */
import type { LockoutStore } from '../../packages/device-auth/src'

/** 创建内存锁定存储 */
export function createMemoryLockoutStore(): LockoutStore {
    const table = new Map<string, Record<string, unknown>>()
    return {
        get: (id): Promise<Record<string, unknown> | null> => {
            const doc = table.get(id)
            return Promise.resolve(doc === undefined ? null : { ...doc })
        },
        insert: (id, value): Promise<boolean> => {
            if (table.has(id)) {
                return Promise.resolve(false)
            }
            table.set(id, { ...value })
            return Promise.resolve(true)
        },
        incWhereLessThan: (id, field, delta, limit): Promise<number> => {
            const doc = table.get(id)
            if (doc === undefined) {
                return Promise.resolve(0)
            }
            const raw = doc[field]
            const current = typeof raw === 'number' ? raw : 0
            if (current >= limit) {
                return Promise.resolve(0)
            }
            doc[field] = current + delta
            return Promise.resolve(1)
        },
        updateWhereLt: (id, field, value, patch): Promise<number> => {
            const doc = table.get(id)
            if (doc === undefined) {
                return Promise.resolve(0)
            }
            const raw = doc[field]
            const current = typeof raw === 'number' ? raw : Number.POSITIVE_INFINITY
            if (!(current < value)) {
                return Promise.resolve(0)
            }
            Object.assign(doc, patch)
            return Promise.resolve(1)
        },
        update: (id, patch): Promise<number> => {
            const doc = table.get(id)
            if (doc === undefined) {
                return Promise.resolve(0)
            }
            Object.assign(doc, patch)
            return Promise.resolve(1)
        },
        remove: (id): Promise<number> => Promise.resolve(table.delete(id) ? 1 : 0),
    }
}
