/**
 * 治理原语单元测试：熔断器的「连续失败才打开」、幂等占位的超时接管与配额的原子判限回滚。
 * 复用约定：用内存 Map 模拟注入的存储适配器，只验证状态机语义，不依赖数据库与网络；
 * 断言覆盖命中、未命中与并发抢占失败三种分支。
 * 关键约束：网络失败未达阈值不得进入半开探测，并发首次失败用原子插入保证不丢计数；
 * pending 超时只能被一个请求 CAS 接管，其余请求继续冲突；配额条件自增判限、条件自减回滚。
 */
import { describe, expect, it } from 'vitest'
import { tierOfAction } from '../../cloudfunctions/cloudbase/lib/quotaTiers'
import { createCircuitBreaker, createIdempotencyManager, createQuotaManager, HttpInputError } from '../../packages/runtime/src/middleware'

/** 存储文档形状 */
type Doc = Record<string, unknown>

/** 判断记录是否满足条件：逐字段严格相等 */
function matches(current: Doc, condition: Doc): boolean {
    return Object.entries(condition).every(([key, expected]) => current[key] === expected)
}

/** 内存存储：模拟跨实例共享的状态文档，同时提供熔断与幂等所需的原语 */
function createMemoryStore() {
    const table = new Map<string, Doc>()
    const removeCalls: string[] = []
    return {
        removeCalls,
        seed: (id: string, value: Doc): void => {
            table.set(id, value)
        },
        get: async (id: string): Promise<Doc | null> => table.get(id) ?? null,
        set: async (id: string, value: Doc): Promise<void> => {
            table.set(id, value)
        },
        insert: async (id: string, value: Doc): Promise<boolean> => {
            if (table.has(id)) return false
            table.set(id, value)
            return true
        },
        updateWhere: async (id: string, condition: Doc, value: Doc): Promise<number> => {
            const current = table.get(id)
            if (current === undefined || !matches(current, condition)) return 0
            table.set(id, { ...current, ...value })
            return 1
        },
        replaceWhere: async (id: string, condition: Doc, value: Doc): Promise<boolean> => {
            const current = table.get(id)
            if (current === undefined || !matches(current, condition)) return false
            table.set(id, { ...current, ...value })
            return true
        },
        remove: async (id: string): Promise<number> => {
            removeCalls.push(id)
            return table.delete(id) ? 1 : 0
        },
    }
}

/** 配额存储：额外提供原子自增与条件自增，模拟数据库的计数语义 */
function createQuotaStore() {
    const table = new Map<string, Doc>()
    return {
        get: async (id: string): Promise<Doc | null> => table.get(id) ?? null,
        insert: async (id: string, value: Doc): Promise<boolean> => {
            if (table.has(id)) return false
            table.set(id, value)
            return true
        },
        inc: async (id: string, field: string, delta: number, initial: Doc): Promise<void> => {
            const current = table.get(id) ?? initial
            table.set(id, { ...current, [field]: Number(current[field] ?? 0) + delta })
        },
        incWhereLessThan: async (id: string, field: string, delta: number, limit: number): Promise<number> => {
            const current = table.get(id) ?? { count: 0 }
            const value = Number(current[field] ?? 0)
            if (value + delta > limit) return 0
            table.set(id, { ...current, [field]: value + delta })
            return 1
        },
        decIfExists: async (id: string, field: string): Promise<number> => {
            const current = table.get(id)
            if (current === undefined || Number(current[field] ?? 0) <= 0) return 0
            table.set(id, { ...current, [field]: Number(current[field] ?? 0) - 1 })
            return 1
        },
        remove: async (id: string): Promise<number> => (table.delete(id) ? 1 : 0),
    }
}

describe('熔断器', () => {
    const createBreaker = (store: ReturnType<typeof createMemoryStore>) => createCircuitBreaker({
        store,
        // 关闭缓存，保证每次断言都读真实状态，避免 TTL 让用例相互影响
        cacheTtlMs: 0,
        recordId: (scope: string): string => `circuit:${scope}`,
        openDurationMs: (kind): number | null => (kind === 'business' ? 30_000 : null),
        networkFailureThreshold: 3,
        networkFailureMs: 30_000,
        probeTimeoutMs: 5_000,
        circuitOpen: (retryAfterSeconds: number): Error => new HttpInputError(`熔断 ${retryAfterSeconds}`, 503),
    })

    it('网络失败未达阈值时只累计，不拦截请求', async () => {
        const breaker = createBreaker(createMemoryStore())

        await breaker.failure(['acct'], null, 'network')
        await breaker.failure(['acct'], null, 'network')

        await expect(breaker.assertClosed(['acct'])).resolves.toBeUndefined()
    })

    it('网络连续失败达到阈值后打开并拦截', async () => {
        const breaker = createBreaker(createMemoryStore())

        await breaker.failure(['acct'], null, 'network')
        await breaker.failure(['acct'], null, 'network')
        await breaker.failure(['acct'], null, 'network')

        await expect(breaker.assertClosed(['acct'])).rejects.toThrow(HttpInputError)
    })

    it('并发首次失败都计数，不因建初值覆盖而丢计数', async () => {
        const store = createMemoryStore()
        let reads = 0
        const originalGet = store.get
        const stalledStore = {
            ...store,
            get: async (id: string): Promise<Doc | null> => {
                reads += 1
                // 前两次读取都返回空，模拟两个请求同时观察到记录不存在
                return reads <= 2 ? null : originalGet(id)
            },
        }
        const breaker = createBreaker(stalledStore)

        await Promise.all([
            breaker.failure(['acct'], null, 'network'),
            breaker.failure(['acct'], null, 'network'),
        ])

        const record = await store.get('circuit:acct')
        expect(record?.['failures']).toBe(2)
    })

    it('业务失败按注入时长直接打开', async () => {
        const breaker = createBreaker(createMemoryStore())

        await breaker.failure(['acct'], 500, 'business')

        await expect(breaker.assertClosed(['acct'])).rejects.toThrow(HttpInputError)
    })

    it('多作用域时首个抢占探测权后仍检查其余被熔断作用域', async () => {
        const store = createMemoryStore()
        const breaker = createBreaker(store)
        // A 已到期可抢占探测，B 仍在熔断中
        store.seed('circuit:A', { state: 'open', until: Date.now() - 1, failures: 3, updatedAt: 0 })
        store.seed('circuit:B', { state: 'open', until: Date.now() + 60_000, failures: 3, updatedAt: 0 })

        await expect(breaker.assertClosed(['A', 'B'])).rejects.toThrow(HttpInputError)
    })

    it('成功后清除记录，后续请求放行', async () => {
        const store = createMemoryStore()
        const breaker = createBreaker(store)

        await breaker.failure(['acct'], 500, 'business')
        await expect(breaker.assertClosed(['acct'])).rejects.toThrow(HttpInputError)

        await breaker.success(['acct'])

        expect(store.removeCalls).toHaveLength(1)
        await expect(breaker.assertClosed(['acct'])).resolves.toBeUndefined()
    })

    it('正常路径没有记录时不写库删除', async () => {
        const store = createMemoryStore()
        const breaker = createBreaker(store)

        await breaker.success(['acct'])

        expect(store.removeCalls).toHaveLength(0)
    })
})

describe('幂等管理器', () => {
    const buildOptions = (store: ReturnType<typeof createMemoryStore>) => ({
        store,
        recordId: (clientId: string, action: string, key: string): string => `${clientId}:${action}:${key}`,
        stuckMs: 1_000,
        expiry: (now: number): number => now + 60_000,
        missingKey: (): Error => new HttpInputError('缺少幂等键'),
        conflict: (retryAfterSeconds: number): Error => new HttpInputError(`冲突 ${retryAfterSeconds}`, 409),
        onStuck: (): void => undefined,
        replayFields: (): readonly string[] => ['result'],
    })

    it('首次占位返回 claim', async () => {
        const manager = createIdempotencyManager(buildOptions(createMemoryStore()))

        await expect(manager.claim('c1', 'demo.write', 'k1', 'req-1')).resolves.toEqual({
            kind: 'claim',
            recordId: 'c1:demo.write:k1',
            requestId: 'req-1',
        })
    })

    it('缺少幂等键时抛注入错误', async () => {
        const manager = createIdempotencyManager(buildOptions(createMemoryStore()))

        await expect(manager.claim('c1', 'demo.write', null, 'req-1')).rejects.toThrow(HttpInputError)
    })

    it('完成后同键重放只返回白名单字段', async () => {
        const manager = createIdempotencyManager(buildOptions(createMemoryStore()))
        const outcome = await manager.claim('c1', 'demo.write', 'k1', 'req-1')
        if (outcome?.kind !== 'claim') throw new Error('首次占位应为 claim')

        await manager.complete(outcome.recordId, outcome.requestId, 'demo.write', { result: { id: 1 }, secret: 'hidden' })

        await expect(manager.claim('c1', 'demo.write', 'k1', 'req-2')).resolves.toEqual({
            kind: 'replay',
            data: { result: { id: 1 } },
        })
    })

    it('pending 未超时时返回冲突并给出重试秒数', async () => {
        const store = createMemoryStore()
        store.seed('c1:demo.write:k1', { status: 'pending', createdAt: Date.now(), updatedAt: Date.now(), expireAt: Date.now() + 60_000 })
        const manager = createIdempotencyManager(buildOptions(store))

        await expect(manager.claim('c1', 'demo.write', 'k1', 'req-2')).resolves.toEqual({
            kind: 'conflict',
            retryAfterSeconds: 1,
        })
    })

    it('pending 超时后由后续请求 CAS 接管', async () => {
        const store = createMemoryStore()
        store.seed('c1:demo.write:k1', { status: 'pending', createdAt: Date.now() - 5_000, updatedAt: 0, expireAt: Date.now() + 60_000 })
        const manager = createIdempotencyManager(buildOptions(store))

        await expect(manager.claim('c1', 'demo.write', 'k1', 'req-2')).resolves.toEqual({
            kind: 'claim',
            recordId: 'c1:demo.write:k1',
            requestId: 'req-2',
        })
    })

    it('接管时 CAS 未命中则继续返回冲突', async () => {
        const store = createMemoryStore()
        store.seed('c1:demo.write:k1', { status: 'pending', createdAt: Date.now() - 5_000, updatedAt: 0, expireAt: Date.now() + 60_000 })
        const manager = createIdempotencyManager({
            ...buildOptions(store),
            store: { ...store, replaceWhere: async (): Promise<boolean> => false },
        })

        await expect(manager.claim('c1', 'demo.write', 'k1', 'req-2')).resolves.toEqual({
            kind: 'conflict',
            retryAfterSeconds: 1,
        })
    })

    it('被接管后旧请求迟到写回不覆盖新状态', async () => {
        const store = createMemoryStore()
        // 构造一个已超时的旧占位，确保新请求走 CAS 接管
        store.seed('c1:demo.write:k1', {
            status: 'pending',
            requestId: 'req-old',
            createdAt: Date.now() - 5_000,
            expireAt: Date.now() + 60_000,
        })
        const manager = createIdempotencyManager(buildOptions(store))
        const fresh = await manager.claim('c1', 'demo.write', 'k1', 'req-new')
        if (fresh?.kind !== 'claim') throw new Error('超时接管应为 claim')

        await manager.complete(fresh.recordId, fresh.requestId, 'demo.write', { result: 'NEW' })
        // 旧请求迟到写回：CAS 条件中的 requestId 已不匹配，不能覆盖已完成的 NEW
        await manager.complete(fresh.recordId, 'req-old', 'demo.write', { result: 'STALE' })

        await expect(manager.claim('c1', 'demo.write', 'k1', 'req-3')).resolves.toEqual({
            kind: 'replay',
            data: { result: 'NEW' },
        })
    })

    it('失败记录返回冲突，不允许直接重放', async () => {
        const store = createMemoryStore()
        store.seed('c1:demo.write:k1', { status: 'failed', createdAt: Date.now(), updatedAt: Date.now(), errorCode: 'X' })
        const manager = createIdempotencyManager(buildOptions(store))

        await expect(manager.claim('c1', 'demo.write', 'k1', 'req-2')).resolves.toEqual({
            kind: 'conflict',
            retryAfterSeconds: 1,
        })
    })
})

describe('日配额档位映射', () => {
    it('只读端点归 read，避免把高频查询算进 write 额度', () => {
        expect(tierOfAction('device.auth/devices')).toBe('read')
        expect(tierOfAction('cloudbase/info')).toBe('read')
    })

    it('状态变更端点归 write', () => {
        expect(tierOfAction('device.auth/session')).toBe('write')
        expect(tierOfAction('device.auth/refresh')).toBe('write')
        expect(tierOfAction('device.auth/logout')).toBe('write')
        expect(tierOfAction('device.auth/device/revoke')).toBe('write')
    })

    it('未登记的动作按最严档位 write 计，不留绕过口', () => {
        expect(tierOfAction('device.auth/unknown')).toBe('write')
        expect(tierOfAction('')).toBe('write')
    })
})

describe('配额管理器', () => {
    const buildOptions = (store: ReturnType<typeof createQuotaStore>) => ({
        store,
        limits: { read: 2, publish: 1 },
        scarceTiers: ['publish'],
        quotaId: (tier: string, now: number): string => `quota:${tier}:${Math.floor(now / 86_400_000)}`,
        reserveId: (tier: string, key: string, now: number): string => `reserve:${tier}:${key}:${Math.floor(now / 86_400_000)}`,
        nextDayExpiry: (now: number): number => now + 86_400_000,
        secondsUntilNextDay: (): number => 3_600,
        limited: (retryAfterSeconds: number, message: string): Error => new HttpInputError(`${message}(${retryAfterSeconds})`, 429),
        noQuotaMessage: (tier: string): string => `额度已用尽:${tier}`,
    })

    it('普通档位达到上限后拒绝，且被拒请求不再累加计数', async () => {
        const manager = createQuotaManager(buildOptions(createQuotaStore()))

        await expect(manager.consume('read', null)).resolves.toHaveProperty('release')
        await expect(manager.consume('read', null)).resolves.toHaveProperty('release')
        await expect(manager.consume('read', null)).rejects.toThrow(HttpInputError)

        expect(await manager.readCount('read')).toBe(2)
    })

    it('普通档位回滚后可以再次消费', async () => {
        const manager = createQuotaManager(buildOptions(createQuotaStore()))

        const claim = await manager.consume('read', null)
        await manager.consume('read', null)
        await claim.release()

        await expect(manager.consume('read', null)).resolves.toHaveProperty('release')
        expect(await manager.readCount('read')).toBe(2)
    })

    it('稀缺档同键重复消费只扣一次', async () => {
        const manager = createQuotaManager(buildOptions(createQuotaStore()))

        const claim = await manager.consume('publish', 'k1')
        expect(await manager.readCount('publish')).toBe(1)

        await expect(manager.consume('publish', 'k1')).rejects.toThrow(HttpInputError)
        expect(await manager.readCount('publish')).toBe(1)

        await claim.release()
        expect(await manager.readCount('publish')).toBe(0)
    })

    it('稀缺档缺幂等键时拒绝且不占用额度', async () => {
        const manager = createQuotaManager(buildOptions(createQuotaStore()))

        await expect(manager.consume('publish', null)).rejects.toThrow(HttpInputError)
        expect(await manager.readCount('publish')).toBe(0)
    })

    it('额度为 0 的档位直接拒绝', async () => {
        const manager = createQuotaManager({
            ...buildOptions(createQuotaStore()),
            limits: { read: 0, publish: 1 },
        })

        await expect(manager.consume('read', null)).rejects.toThrow(HttpInputError)
    })

    it('未登记档位按零额度拒绝，不留绕过口', async () => {
        const manager = createQuotaManager(buildOptions(createQuotaStore()))

        await expect(manager.consume('unknownTier', null)).rejects.toThrow(HttpInputError)
        expect(await manager.readCount('unknownTier')).toBe(0)
    })

    it('稀缺档预留写入抛错时回滚主计数', async () => {
        const store = createQuotaStore()
        const originalInsert = store.insert
        const failingStore = {
            ...store,
            insert: async (id: string, value: Doc): Promise<boolean> => {
                if (id.startsWith('reserve:')) throw new Error('write failed')
                return originalInsert(id, value)
            },
        }
        const manager = createQuotaManager(buildOptions(failingStore))

        await expect(manager.consume('publish', 'k1')).rejects.toThrow(HttpInputError)
        // 主计数已被回滚，不白吃额度
        expect(await manager.readCount('publish')).toBe(0)
    })

    it('配额文档在回滚前被清理时不创建负计数', async () => {
        const store = createQuotaStore()
        let clearBeforeDec = false
        const wrappedStore = {
            ...store,
            decIfExists: async (id: string, field: string): Promise<number> => {
                if (clearBeforeDec) await store.remove(id)
                return store.decIfExists(id, field)
            },
        }
        const manager = createQuotaManager(buildOptions(wrappedStore))
        const claim = await manager.consume('read', null)
        clearBeforeDec = true
        await claim.release()
        expect(await manager.readCount('read')).toBe(0)
    })
})
