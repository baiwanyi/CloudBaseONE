/**
 * 分布式准入单元测试：固定窗口判限与失败锁定的跨实例共享、窗口重置、达阈值与 fail-open。
 * 复用约定：用内存存储实现 WindowLimitStore / LockoutStore 契约，不连数据库；
 * 两个锁定实例共享同一份存储即代表两个云函数实例，锁定必须互相可见。
 * 关键约束：limit 为 0 时首次调用即拒绝；跨窗口片后重新计数；
 * 存储读失败必须 fail-open（按未锁定返回），不得因治理故障拒绝全部请求。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CLOUDBASE_COLLECTIONS } from '../../cloudfunctions/cloudbase/lib/constants'
import { consumeWindow, type WindowLimitStore } from '../../cloudfunctions/cloudbase/lib/distributedLimit'
import { createFailureLockout, type LockoutStore } from '../../packages/device-auth/src'
import { createMemoryLockoutStore } from '../stubs/memory-lockout-store'

/** 失败计数窗口与锁定长度：与生产常量保持同一量级 */
const WINDOW_MS = 10 * 60 * 1000
const LOCK_MS = 15 * 60 * 1000
const FAILURE_LIMIT = 5

/** 内存窗口存储：只实现窗口计数需要的两个原语 */
function createMemoryWindowStore(): WindowLimitStore {
    const table = new Map<string, { count: number }>()
    return {
        insertDoc: (collection, id, value): Promise<boolean> => {
            if (table.has(id)) {
                return Promise.resolve(false)
            }
            const count = value['count']
            table.set(id, { count: typeof count === 'number' ? count : 0 })
            return Promise.resolve(true)
        },
        incWhereLessThan: (collection, id, field, delta, limit): Promise<number> => {
            void collection
            void field
            const doc = table.get(id)
            if (doc === undefined || doc.count >= limit) {
                return Promise.resolve(0)
            }
            doc.count += delta
            return Promise.resolve(1)
        },
    }
}

/** 构造签名维度的失败锁定 */
function buildLockout(store: LockoutStore): ReturnType<typeof createFailureLockout> {
    return createFailureLockout({
        store,
        namespace: 'signature',
        failureLimit: FAILURE_LIMIT,
        windowMs: WINDOW_MS,
        lockMs: LOCK_MS,
    })
}

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-04T00:00:00Z'))
})

afterEach(() => {
    vi.useRealTimers()
})

describe('固定窗口判限', () => {
    it('额度内放行，达到上限后拒绝', async () => {
        const store = createMemoryWindowStore()

        await expect(consumeWindow(store, 'qps:dev-1', 2, 1000)).resolves.toBe(true)
        await expect(consumeWindow(store, 'qps:dev-1', 2, 1000)).resolves.toBe(true)
        await expect(consumeWindow(store, 'qps:dev-1', 2, 1000)).resolves.toBe(false)
    })

    it('limit 为 0 时首次调用即拒绝', async () => {
        const store = createMemoryWindowStore()

        await expect(consumeWindow(store, 'qps:dev-2', 0, 1000)).resolves.toBe(false)
    })

    it('不同业务键互不占用额度', async () => {
        const store = createMemoryWindowStore()

        await expect(consumeWindow(store, 'qps:dev-3', 1, 1000)).resolves.toBe(true)
        await expect(consumeWindow(store, 'qps:dev-3', 1, 1000)).resolves.toBe(false)
        await expect(consumeWindow(store, 'qps:dev-4', 1, 1000)).resolves.toBe(true)
    })

    it('跨窗口片后重新计数', async () => {
        const store = createMemoryWindowStore()

        await expect(consumeWindow(store, 'qps:dev-5', 1, 1000)).resolves.toBe(true)
        await expect(consumeWindow(store, 'qps:dev-5', 1, 1000)).resolves.toBe(false)
        vi.setSystemTime(new Date('2026-12-04T00:00:02Z'))
        await expect(consumeWindow(store, 'qps:dev-5', 1, 1000)).resolves.toBe(true)
    })

    it('窗口文档写入固定集合', async () => {
        const table: string[] = []
        const store: WindowLimitStore = {
            insertDoc: (collection, id, value): Promise<boolean> => {
                void id
                void value
                table.push(collection)
                return Promise.resolve(true)
            },
            incWhereLessThan: (): Promise<number> => Promise.resolve(1),
        }

        await consumeWindow(store, 'qps:dev-6', 1, 1000)

        expect(table).toEqual([CLOUDBASE_COLLECTIONS.rateLimits])
    })
})

describe('失败锁定', () => {
    it('第 5 次失败写入锁定，锁定时长等于配置', async () => {
        const store = createMemoryLockoutStore()
        const lockout = buildLockout(store)

        for (let index = 0; index < FAILURE_LIMIT - 1; index += 1) {
            await lockout.noteFailure('dev-1|1.2.3.4')
            const state = await lockout.read('dev-1|1.2.3.4')
            expect(state.lockedUntil).toBeNull()
        }
        await lockout.noteFailure('dev-1|1.2.3.4')

        const state = await lockout.read('dev-1|1.2.3.4')
        expect(state.lockedUntil).toBe(Date.now() + LOCK_MS)
    })

    it('两个实例共享同一存储时锁定互相可见', async () => {
        const store = createMemoryLockoutStore()
        const instanceA = buildLockout(store)
        const instanceB = buildLockout(store)

        for (let index = 0; index < FAILURE_LIMIT; index += 1) {
            await instanceA.noteFailure('dev-1|1.2.3.4')
        }

        const state = await instanceB.read('dev-1|1.2.3.4')
        expect(state.lockedUntil).not.toBeNull()
    })

    it('不同键的失败计数互不影响', async () => {
        const store = createMemoryLockoutStore()
        const lockout = buildLockout(store)

        for (let index = 0; index < FAILURE_LIMIT; index += 1) {
            await lockout.noteFailure('dev-1|1.2.3.4')
        }

        const other = await lockout.read('dev-1|5.6.7.8')
        expect(other).toEqual({ lockedUntil: null, failCount: 0 })
    })

    it('窗口过期后计数归零，不延续旧失败', async () => {
        const store = createMemoryLockoutStore()
        const lockout = buildLockout(store)

        for (let index = 0; index < FAILURE_LIMIT - 1; index += 1) {
            await lockout.noteFailure('dev-1|1.2.3.4')
        }
        expect((await lockout.read('dev-1|1.2.3.4')).failCount).toBe(FAILURE_LIMIT - 1)

        vi.setSystemTime(new Date(Date.now() + WINDOW_MS + 1))
        expect((await lockout.read('dev-1|1.2.3.4')).failCount).toBe(0)

        await lockout.noteFailure('dev-1|1.2.3.4')
        expect((await lockout.read('dev-1|1.2.3.4')).failCount).toBe(1)
    })

    it('清除后计数与锁定一并消失', async () => {
        const store = createMemoryLockoutStore()
        const lockout = buildLockout(store)

        for (let index = 0; index < FAILURE_LIMIT; index += 1) {
            await lockout.noteFailure('dev-1|1.2.3.4')
        }
        await lockout.clear('dev-1|1.2.3.4')

        expect(await lockout.read('dev-1|1.2.3.4')).toEqual({ lockedUntil: null, failCount: 0 })
    })

    it('lock 可直接写入指定锁定截止时间', async () => {
        const store = createMemoryLockoutStore()
        const lockout = buildLockout(store)
        const lockedUntil = Date.now() + LOCK_MS

        await lockout.lock('code:abcd1234', lockedUntil)

        expect(await lockout.read('code:abcd1234')).toEqual({ lockedUntil, failCount: 0 })
    })

    it('锁定到期后自动放行', async () => {
        const store = createMemoryLockoutStore()
        const lockout = buildLockout(store)

        for (let index = 0; index < FAILURE_LIMIT; index += 1) {
            await lockout.noteFailure('dev-1|1.2.3.4')
        }
        expect((await lockout.read('dev-1|1.2.3.4')).lockedUntil).not.toBeNull()

        vi.setSystemTime(new Date(Date.now() + LOCK_MS + 1))
        expect((await lockout.read('dev-1|1.2.3.4')).lockedUntil).toBeNull()
    })

    it('存储读失败时按未锁定返回（fail-open）', async () => {
        const failingStore: LockoutStore = {
            get: (): Promise<Record<string, unknown> | null> => Promise.reject(new Error('db down')),
            insert: (): Promise<boolean> => Promise.reject(new Error('db down')),
            incWhereLessThan: (): Promise<number> => Promise.reject(new Error('db down')),
            updateWhereLt: (): Promise<number> => Promise.reject(new Error('db down')),
            update: (): Promise<number> => Promise.reject(new Error('db down')),
            remove: (): Promise<number> => Promise.reject(new Error('db down')),
        }
        const lockout = buildLockout(failingStore)

        await expect(lockout.read('dev-1|1.2.3.4')).resolves.toEqual({ lockedUntil: null, failCount: 0 })
    })
})
