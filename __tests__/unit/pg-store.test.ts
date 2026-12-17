/**
 * PostgreSQL 持久化 Store 单元测试：建表语句、kv 层参数化 SQL 与返回值映射、
 * 内存 kv 上的过期/CAS 行为，以及各状态机适配器与中间件原语的联动。
 * 复用约定：SQL 层使用记录调用的桩执行器断言语句与参数，不断言真实数据库执行；
 * 行为层使用内存 kv 实现同一 PgKvStore 契约，驱动幂等、熔断、配额、锁定、令牌与限流原语。
 * 关键约束：过期记录必须被读取与条件更新忽略、insert 可接管；条件不匹配的写入不得生效；
 * 非法字段名与表名必须拒绝；SQL 不得拼接外部输入。
 */
import { describe, expect, it } from 'vitest'
import { createFailureLockout } from '../../packages/device-auth/src'
import { createCircuitBreaker, createIdempotencyManager, createQuotaManager } from '../../packages/runtime/src/middleware'
import {
    createAccessTokenManager,
    type MiniWechatCallOptions,
    type MiniWechatCallResult,
    type MiniWechatClient,
} from '../../packages/wechat-mini/src'
import {
    buildPgKvSchemaSql,
    createPgAccessTokenStore,
    createPgCircuitStore,
    createPgIdempotencyStore,
    createPgKvStore,
    createPgLockoutStore,
    createPgQuotaStore,
    createPgTaskLockStore,
    createPgWindowLimiter,
    DEFAULT_PG_KV_TABLE,
    type PgKvStore,
    type PgStoreExecutor,
} from '../../sdk/modules/pg'

/** 模拟时间流逝的测试时钟 */
function createClock(): { readonly now: () => number; readonly advance: (ms: number) => void } {
    let value = 1_700_000_000_000
    return {
        now: (): number => value,
        advance: (ms: number): void => {
            value += ms
        },
    }
}

/** 记录 SQL 与参数的桩执行器 */
function createStubExecutor(
    responder: (sql: string, params: readonly unknown[]) => Record<string, unknown>[],
): { readonly executor: PgStoreExecutor; readonly calls: { readonly sql: string; readonly params: readonly unknown[] }[] } {
    const calls: { readonly sql: string; readonly params: readonly unknown[] }[] = []
    const executor: PgStoreExecutor = {
        query: async <T extends Record<string, unknown>>(
            sql: string,
            params: readonly unknown[] = [],
        ): Promise<{ rows: T[]; rowCount: number | null }> => {
            calls.push({ sql, params })
            const rows = responder(sql, params)
            return { rows: rows as T[], rowCount: rows.length }
        },
    }
    return { executor, calls }
}

/** 内存 kv 行：数据与过期时间戳 */
interface MemoryKvRow {
    data: Record<string, unknown>
    expireAt: number | null
}

/** 内存键值实现：与 PgKvStore 契约同语义，用于验证适配器与状态机行为 */
function createMemoryKv(clock: () => number): PgKvStore {
    const rows = new Map<string, MemoryKvRow>()
    const keyOf = (namespace: string, id: string): string => `${namespace}\u0000${id}`
    const alive = (row: MemoryKvRow | undefined): row is MemoryKvRow =>
        row !== undefined && (row.expireAt === null || row.expireAt > clock())
    const expireOf = (options?: { readonly expireAt?: number | null }): number | null | undefined => options?.expireAt
    const writeExpire = (current: MemoryKvRow, expireAt: number | null | undefined): number | null =>
        expireAt === undefined ? current.expireAt : expireAt

    function updateCount(
        namespace: string,
        id: string,
        condition: Record<string, unknown>,
        patch: Record<string, unknown>,
        expireAt?: number | null,
    ): number {
        const row = rows.get(keyOf(namespace, id))
        if (!alive(row)) return 0
        const matched = Object.entries(condition).every(([key, expected]) => row.data[key] === expected)
        if (!matched) return 0
        rows.set(keyOf(namespace, id), {
            data: { ...row.data, ...patch },
            expireAt: writeExpire(row, expireAt),
        })
        return 1
    }

    return {
        get: async (namespace, id): Promise<Record<string, unknown> | null> => {
            const row = rows.get(keyOf(namespace, id))
            return alive(row) ? { ...row.data } : null
        },
        set: async (namespace, id, value, options): Promise<void> => {
            rows.set(keyOf(namespace, id), { data: { ...value }, expireAt: expireOf(options) ?? null })
        },
        insert: async (namespace, id, value, options): Promise<boolean> => {
            const key = keyOf(namespace, id)
            const row = rows.get(key)
            if (alive(row)) return false
            rows.set(key, { data: { ...value }, expireAt: expireOf(options) ?? null })
            return true
        },
        update: async (namespace, id, patch, options): Promise<number> => {
            const key = keyOf(namespace, id)
            const row = rows.get(key)
            if (!alive(row)) return 0
            rows.set(key, { data: { ...row.data, ...patch }, expireAt: writeExpire(row, expireOf(options)) })
            return 1
        },
        updateWhere: async (namespace, id, condition, patch, options): Promise<number> =>
            updateCount(namespace, id, condition, patch, expireOf(options)),
        replaceWhere: async (namespace, id, condition, patch, options): Promise<boolean> =>
            updateCount(namespace, id, condition, patch, expireOf(options)) === 1,
        updateWhereLt: async (namespace, id, field, value, patch, options): Promise<number> => {
            const row = rows.get(keyOf(namespace, id))
            if (!alive(row)) return 0
            const actual = row.data[field]
            if (typeof actual !== 'number' || !(actual < value)) return 0
            return updateCount(namespace, id, {}, patch, expireOf(options))
        },
        updateWhereGt: async (namespace, id, field, value, patch, options): Promise<number> => {
            const row = rows.get(keyOf(namespace, id))
            if (!alive(row)) return 0
            const actual = row.data[field]
            if (typeof actual !== 'number' || !(actual > value)) return 0
            return updateCount(namespace, id, {}, patch, expireOf(options))
        },
        inc: async (namespace, id, field, delta, initial, options): Promise<void> => {
            const key = keyOf(namespace, id)
            if (!alive(rows.get(key))) {
                rows.set(key, { data: { ...initial, [field]: 0 }, expireAt: expireOf(options) ?? null })
            }
            const row = rows.get(key)
            if (!alive(row)) return
            const actual = row.data[field]
            rows.set(key, {
                ...row,
                data: { ...row.data, [field]: (typeof actual === 'number' ? actual : 0) + delta },
            })
        },
        incWhereLessThan: async (namespace, id, field, delta, limit): Promise<number> => {
            const row = rows.get(keyOf(namespace, id))
            if (!alive(row)) return 0
            const actual = row.data[field]
            if (typeof actual !== 'number' || !(actual < limit)) return 0
            return updateCount(namespace, id, {}, { [field]: actual + delta })
        },
        decIfExists: async (namespace, id, field): Promise<number> => {
            const row = rows.get(keyOf(namespace, id))
            if (!alive(row)) return 0
            const actual = row.data[field]
            if (typeof actual !== 'number' || !(actual > 0)) return 0
            return updateCount(namespace, id, {}, { [field]: actual - 1 })
        },
        remove: async (namespace, id): Promise<number> => (rows.delete(keyOf(namespace, id)) ? 1 : 0),
        removeWhere: async (namespace, id, condition): Promise<number> => {
            const key = keyOf(namespace, id)
            const row = rows.get(key)
            if (!alive(row)) return 0
            const matched = Object.entries(condition).every(([field, expected]) => row.data[field] === expected)
            if (!matched) return 0
            rows.delete(key)
            return 1
        },
        removeExpired: async (limit): Promise<number> => {
            let removed = 0
            for (const [key, row] of rows) {
                if (removed >= limit) break
                if (row.expireAt !== null && row.expireAt <= clock()) {
                    rows.delete(key)
                    removed += 1
                }
            }
            return removed
        },
    }
}

describe('建表语句', () => {
    it('生成建表与过期索引语句，默认表名符合约定', () => {
        const statements = buildPgKvSchemaSql()
        expect(statements[0]).toContain(`CREATE TABLE IF NOT EXISTS "${DEFAULT_PG_KV_TABLE}"`)
        expect(statements[0]).toContain('PRIMARY KEY (namespace, id)')
        expect(statements[1]).toContain('expire_at')
    })

    it('非法表名与字段名被拒绝', async () => {
        const { executor } = createStubExecutor((): Record<string, unknown>[] => [])
        expect(() => createPgKvStore({ executor, table: 'kv; DROP TABLE users' })).toThrow('非法标识符')
        const kv = createPgKvStore({ executor })
        await expect(kv.incWhereLessThan('ns', 'id', 'bad field', 1, 10)).rejects.toThrow('非法字段名')
        await expect(kv.removeExpired(0)).rejects.toThrow('limit 必须是正整数')
    })
})

describe('键值 Store 的 SQL 与返回值映射', () => {
    it('get 只读取未过期记录，返回值取 data 列', async () => {
        const clock = createClock()
        const { executor, calls } = createStubExecutor((sql): Record<string, unknown>[] =>
            sql.includes('SELECT data') ? [{ data: { value: 1 } }] : [],
        )
        const kv = createPgKvStore({ executor, now: clock.now })

        const result = await kv.get('ns', 'k')
        expect(result).toEqual({ value: 1 })
        expect(calls[0]?.sql).toContain('(expire_at IS NULL OR expire_at > $3)')
        expect(calls[0]?.params).toEqual(['ns', 'k', clock.now()])
        expect(calls[0]?.sql).not.toContain('ns')
        expect(calls[0]?.sql).not.toContain("'k'")
    })

    it('get 对缺失行返回 null，对非对象 data 抛错', async () => {
        const empty = createStubExecutor((): Record<string, unknown>[] => [])
        const kvEmpty = createPgKvStore({ executor: empty.executor })
        expect(await kvEmpty.get('ns', 'missing')).toBeNull()

        const corrupted = createStubExecutor((): Record<string, unknown>[] => [{ data: 'broken' }])
        const kvCorrupted = createPgKvStore({ executor: corrupted.executor })
        await expect(kvCorrupted.get('ns', 'k')).rejects.toThrow('存储记录 data 不是对象')
    })

    it('insert 原子创建，过期记录可被接管', async () => {
        const clock = createClock()
        const { executor, calls } = createStubExecutor((): Record<string, unknown>[] => [{ id: 'k' }])
        const kv = createPgKvStore({ executor, now: clock.now })

        expect(await kv.insert('ns', 'k', { value: 1 }, { expireAt: 5000 })).toBe(true)
        expect(calls[0]?.sql).toContain('ON CONFLICT (namespace, id) DO UPDATE')
        expect(calls[0]?.sql).toContain('WHERE kv.expire_at IS NOT NULL AND kv.expire_at <= $5')
        expect(calls[0]?.params).toEqual(['ns', 'k', JSON.stringify({ value: 1 }), 5000, clock.now()])

        const rejected = createStubExecutor((): Record<string, unknown>[] => [])
        const kvRejected = createPgKvStore({ executor: rejected.executor })
        expect(await kvRejected.insert('ns', 'k', { value: 1 })).toBe(false)
    })

    it('条件更新与条件替换以 JSONB 包含条件与受影响行数判定', async () => {
        const { executor, calls } = createStubExecutor((): Record<string, unknown>[] => [{ id: 'k' }])
        const kv = createPgKvStore({ executor })

        expect(await kv.replaceWhere('ns', 'k', { status: 'pending' }, { status: 'done' })).toBe(true)
        expect(calls[0]?.sql).toContain('kv.data @> $5::jsonb')
        expect(calls[0]?.params[3]).toBe(JSON.stringify({ status: 'done' }))
        expect(calls[0]?.params[4]).toBe(JSON.stringify({ status: 'pending' }))

        const noRow = createStubExecutor((): Record<string, unknown>[] => [])
        const kvNoRow = createPgKvStore({ executor: noRow.executor })
        expect(await kvNoRow.replaceWhere('ns', 'k', { status: 'pending' }, { status: 'done' })).toBe(false)
    })

    it('条件比较更新与条件自增生成阈值比较语句', async () => {
        const clock = createClock()
        const { executor, calls } = createStubExecutor((): Record<string, unknown>[] => [{ id: 'k' }])
        const kv = createPgKvStore({ executor, now: clock.now })

        await kv.updateWhereLt('ns', 'k', 'windowStart', 100, { failCount: 0 })
        expect(calls[0]?.sql).toContain("jsonb_typeof(kv.data -> $5::text) = 'number'")
        expect(calls[0]?.sql).toContain('::numeric < $6::numeric')
        expect(calls[0]?.params[5]).toBe(100)

        await kv.incWhereLessThan('ns', 'k', 'count', 1, 3)
        expect(calls[1]?.sql).toContain('jsonb_set(kv.data, ARRAY[$4::text]')
        expect(calls[1]?.sql).toContain('::numeric < $6::numeric')
        expect(calls[1]?.params[5]).toBe(3)

        await kv.decIfExists('ns', 'k', 'count')
        expect(calls[2]?.sql).toContain('::numeric > 0')
    })

    it('条件删除按 JSONB 包含条件判定', async () => {
        const { executor, calls } = createStubExecutor((): Record<string, unknown>[] => [{ id: 'k' }])
        const kv = createPgKvStore({ executor })

        expect(await kv.removeWhere('ns', 'k', { owner: 'o1' })).toBe(1)
        expect(calls[0]?.sql).toContain('kv.data @> $3::jsonb')
        expect(calls[0]?.params).toEqual(['ns', 'k', JSON.stringify({ owner: 'o1' })])
    })

    it('常量字段的批量清理与计数按返回值判定', async () => {
        const { executor, calls } = createStubExecutor((): Record<string, unknown>[] => [{ id: '1' }, { id: '2' }])
        const kv = createPgKvStore({ executor })

        expect(await kv.removeExpired(2)).toBe(2)
        expect(calls[0]?.sql).toContain('ctid IN')
        expect(calls[0]?.sql).toContain('LIMIT $2')
    })
})

describe('内存 kv 上的过期与 CAS 语义', () => {
    it('过期记录读取返回 null，insert 可接管', async () => {
        const clock = createClock()
        const kv = createMemoryKv(clock.now)

        expect(await kv.insert('ns', 'k', { value: 1 }, { expireAt: clock.now() + 1000 })).toBe(true)
        expect(await kv.insert('ns', 'k', { value: 2 }, { expireAt: clock.now() + 2000 })).toBe(false)
        clock.advance(1001)
        expect(await kv.get('ns', 'k')).toBeNull()
        expect(await kv.insert('ns', 'k', { value: 2 }, { expireAt: clock.now() + 2000 })).toBe(true)
        expect(await kv.get('ns', 'k')).toEqual({ value: 2 })
    })
})

describe('状态机存储适配器', () => {
    it('幂等存储支持占位、完成写回与重放', async () => {
        const kv = createMemoryKv(createClock().now)
        const manager = createIdempotencyManager({
            store: createPgIdempotencyStore(kv, 'idempotency'),
            recordId: (_clientId, _action, key) => `idem-${key}`,
            stuckMs: 1000,
            expiry: (now) => now + 60_000,
            missingKey: () => new Error('缺少幂等键'),
            conflict: (retryAfterSeconds) => new Error(`冲突：${String(retryAfterSeconds)}`),
            onStuck: () => undefined,
            replayFields: () => ['result'],
        })

        const claim = await manager.claim('c1', 'a1', 'k1', 'r1')
        expect(claim.kind).toBe('claim')
        if (claim.kind !== 'claim') return
        await manager.complete(claim.recordId, 'r1', 'a1', { result: 'ok' })
        expect(await manager.claim('c1', 'a1', 'k1', 'r2')).toEqual({ kind: 'replay', data: { result: 'ok' } })
    })

    it('熔断存储按条件抢占半开探测权', async () => {
        const kv = createMemoryKv(createClock().now)
        const breaker = createCircuitBreaker({
            store: createPgCircuitStore(kv, 'circuit'),
            cacheTtlMs: 0,
            recordId: (scope) => `circuit-${scope}`,
            openDurationMs: () => 500,
            networkFailureThreshold: 1,
            networkFailureMs: 500,
            probeTimeoutMs: 100,
            circuitOpen: (retryAfterSeconds) => new Error(`open:${String(retryAfterSeconds)}`),
        })
        await kv.set('circuit', 'circuit-upstream', {
            state: 'open',
            until: Date.now() - 1,
            failures: 1,
            openedAt: Date.now() - 500,
            updatedAt: Date.now() - 500,
        })

        await breaker.assertClosed(['upstream'])
        expect((await kv.get('circuit', 'circuit-upstream'))?.['state']).toBe('probing')
        await expect(breaker.assertClosed(['upstream'])).rejects.toThrow('open:')
    })

    it('配额存储通过条件自增判限并支持回滚', async () => {
        const kv = createMemoryKv(createClock().now)
        const manager = createQuotaManager<'read'>({
            store: createPgQuotaStore(kv, 'quota'),
            limits: { read: 1 },
            scarceTiers: [],
            quotaId: (tier) => `q-${tier}`,
            reserveId: (tier) => `r-${tier}`,
            nextDayExpiry: (now) => now + 60_000,
            secondsUntilNextDay: () => 60,
            limited: (retryAfterSeconds, message) => new Error(`${message}:${String(retryAfterSeconds)}`),
            noQuotaMessage: () => '额度已用尽',
        })

        const claim = await manager.consume('read', null)
        expect(await manager.readCount('read')).toBe(1)
        await expect(manager.consume('read', null)).rejects.toThrow('额度已用尽')
        await claim.release()
        expect(await manager.readCount('read')).toBe(0)
    })

    it('失败锁定存储累计失败并写入锁定', async () => {
        const kv = createMemoryKv(createClock().now)
        const lockout = createFailureLockout({
            store: createPgLockoutStore(kv, 'lockout'),
            namespace: 'pair',
            failureLimit: 2,
            windowMs: 60_000,
            lockMs: 30_000,
        })

        await lockout.noteFailure('ip1')
        expect((await lockout.read('ip1')).failCount).toBe(1)
        await lockout.noteFailure('ip1')
        expect((await lockout.read('ip1')).lockedUntil).not.toBeNull()
        await lockout.clear('ip1')
        expect((await lockout.read('ip1')).lockedUntil).toBeNull()
    })

    it('小程序令牌存储适配器驱动令牌刷新与状态读取', async () => {
        const kv = createMemoryKv(createClock().now)
        const calls: MiniWechatCallOptions[] = []
        const client: MiniWechatClient = {
            call: async (options): Promise<MiniWechatCallResult> => {
                calls.push(options)
                return { payload: { access_token: 'TK', expires_in: 7200 }, raw: null, contentType: 'application/json' }
            },
        }
        const manager = createAccessTokenManager({
            appId: 'wx_pg',
            appSecret: 'secret',
            store: createPgAccessTokenStore(kv, 'wechat-mini'),
            codec: {
                seal: (plain): string => Buffer.from(plain, 'utf8').toString('base64'),
                open: (cipher): string => Buffer.from(cipher, 'base64').toString('utf8'),
            },
            client,
        })

        expect(await manager.get()).toBe('TK')
        expect(calls).toHaveLength(1)
        await manager.invalidate()
        expect(await manager.get({ force: true })).toBe('TK')
        expect(calls).toHaveLength(2)
    })

    it('任务时间片认领存储按 owner 条件释放，过期后可重新认领', async () => {
        const clock = createClock()
        const kv = createMemoryKv(clock.now)
        const lockStore = createPgTaskLockStore(kv, 'scheduler')

        expect(await lockStore.tryAcquire('task_100', 'owner-a', clock.now() + 1000)).toBe(true)
        expect(await lockStore.tryAcquire('task_100', 'owner-b', clock.now() + 1000)).toBe(false)
        expect(await lockStore.release('task_100', 'owner-b')).toBe(false)
        expect(await lockStore.release('task_100', 'owner-a')).toBe(true)
        expect(await lockStore.tryAcquire('task_100', 'owner-b', clock.now() + 1000)).toBe(true)

        clock.advance(1001)
        expect(await lockStore.tryAcquire('task_100', 'owner-c', clock.now() + 1000)).toBe(true)
    })

    it('分布式窗口限流按固定窗口判限并跨窗口重置', async () => {
        const clock = createClock()
        const kv = createMemoryKv(clock.now)
        const limiter = createPgWindowLimiter(kv, { namespace: 'rate', windowMs: 1000, limit: 2, now: clock.now })

        expect(await limiter.consume('ip:1')).toBe(true)
        expect(await limiter.consume('ip:1')).toBe(true)
        expect(await limiter.consume('ip:1')).toBe(false)
        expect(await limiter.consume('ip:2')).toBe(true)

        clock.advance(1000)
        expect(await limiter.consume('ip:1')).toBe(true)
    })
})
