/**
 * 定时事件归一与任务调度单元测试：Timer 事件收窄、任务窗口判定、时间片认领幂等、
 * 单任务失败隔离与执行摘要。
 * 复用约定：锁存储用内存实现并注入时钟，不访问数据库；调度器与事件时间解耦，可复现。
 * 关键约束：非 Timer 事件必须抛 TimerEventError；同一时间片成功后不得重复执行；
 * 失败任务释放认领以允许重试，且不得影响后续任务。
 */
import { describe, expect, it } from 'vitest'
import {
    createScheduler,
    isTimerEvent,
    normalizeTimerEvent,
    TimerEventError,
    type ScheduledTask,
    type TaskLockStore,
} from '../../packages/runtime/src/core'

/** 定时事件样本：带时区的 ISO 时间 */
function timerEvent(time: string): Record<string, unknown> {
    return { Type: 'Timer', TriggerName: 'jobs-every-minute', Time: time, Message: 'tick' }
}

/** 可推进的测试时钟 */
function createClock(start = 1_700_000_000_000): { readonly now: () => number; readonly advance: (ms: number) => void } {
    let value = start
    return {
        now: (): number => value,
        advance: (ms: number): void => {
            value += ms
        },
    }
}

/** 内存时间片认领存储：支持过期接管与 owner 条件释放 */
function createMemoryLockStore(clock: () => number): {
    readonly store: TaskLockStore
    readonly locks: Map<string, { readonly owner: string; readonly expiresAt: number }>
    readonly calls: { readonly action: 'acquire' | 'release'; readonly id: string }[]
} {
    const locks = new Map<string, { readonly owner: string; readonly expiresAt: number }>()
    const calls: { readonly action: 'acquire' | 'release'; readonly id: string }[] = []
    const store: TaskLockStore = {
        tryAcquire: async (id, owner, expiresAt): Promise<boolean> => {
            calls.push({ action: 'acquire', id })
            const existing = locks.get(id)
            if (existing !== undefined && existing.expiresAt > clock()) return false
            locks.set(id, { owner, expiresAt })
            return true
        },
        release: async (id, owner): Promise<boolean> => {
            calls.push({ action: 'release', id })
            const existing = locks.get(id)
            if (existing === undefined || existing.owner !== owner) return false
            locks.delete(id)
            return true
        },
    }
    return { store, locks, calls }
}

describe('定时事件归一', () => {
    it('识别 Timer 事件并解析计划时间', () => {
        const event = timerEvent('2026-12-17T02:00:00Z')

        expect(isTimerEvent(event)).toBe(true)
        expect(isTimerEvent({ httpMethod: 'GET', path: '/jobs' })).toBe(false)
        expect(normalizeTimerEvent(event)).toEqual({
            triggerName: 'jobs-every-minute',
            scheduledAt: Date.parse('2026-12-17T02:00:00Z'),
            scheduledTime: '2026-12-17T02:00:00Z',
            message: 'tick',
        })
    })

    it('非 Timer、缺字段与无时区时间一律抛 TimerEventError', () => {
        expect(() => normalizeTimerEvent({ httpMethod: 'GET' })).toThrow(TimerEventError)
        expect(() => normalizeTimerEvent({ Type: 'Timer', Time: '2026-12-17T02:00:00Z' })).toThrow('缺少 TriggerName')
        expect(() => normalizeTimerEvent({ Type: 'Timer', TriggerName: 't' })).toThrow('Time 缺失')
        expect(() => normalizeTimerEvent({ Type: 'Timer', TriggerName: 't', Time: '2026-12-17 02:00:00' })).toThrow('Time 缺失')
    })
})

describe('任务调度器', () => {
    it('按声明顺序执行任务并返回摘要，成功后保留时间片认领', async () => {
        const clock = createClock()
        const memory = createMemoryLockStore(clock.now)
        const ran: string[] = []
        const tasks: readonly ScheduledTask[] = [
            { name: 'point-expire', intervalMs: 60_000, run: (ctx): void => { ran.push(`${ctx.name}@${String(ctx.slot)}`) } },
            { name: 'credit-reconcile', intervalMs: 60_000, run: (ctx): void => { ran.push(ctx.name) } },
        ]
        const scheduler = createScheduler({ tasks, lockStore: memory.store, now: clock.now })

        const summary = await scheduler.handleTimer(timerEvent('2026-12-17T02:00:00Z'))

        expect(summary.ok).toBe(true)
        expect(summary.triggerName).toBe('jobs-every-minute')
        expect(summary.results.map((item) => item.status)).toEqual(['executed', 'executed'])
        expect(ran).toEqual([
            `point-expire@${String(Date.parse('2026-12-17T02:00:00Z'))}`,
            'credit-reconcile',
        ])
        expect(memory.locks.size).toBe(2)
    })

    it('同一时间片重复触发时跳过已认领任务', async () => {
        const clock = createClock()
        const memory = createMemoryLockStore(clock.now)
        let runCount = 0
        const scheduler = createScheduler({
            tasks: [{ name: 'monthly-settle', intervalMs: 60_000, run: (): void => { runCount += 1 } }],
            lockStore: memory.store,
            now: clock.now,
        })
        const event = timerEvent('2026-12-17T02:00:00Z')

        await scheduler.handleTimer(event)
        const second = await scheduler.handleTimer(event)

        expect(runCount).toBe(1)
        expect(second.results).toEqual([
            { name: 'monthly-settle', status: 'skipped', skippedReason: 'locked', durationMs: 0 },
        ])
        expect(second.ok).toBe(true)
    })

    it('窗口谓词不命中时跳过且不占用认领', async () => {
        const clock = createClock()
        const memory = createMemoryLockStore(clock.now)
        let runCount = 0
        const scheduler = createScheduler({
            tasks: [{
                name: 'daily-report',
                intervalMs: 86_400_000,
                shouldRun: (scheduledAt): boolean => new Date(scheduledAt).getUTCHours() === 2,
                run: (): void => { runCount += 1 },
            }],
            lockStore: memory.store,
            now: clock.now,
        })

        const skipped = await scheduler.handleTimer(timerEvent('2026-12-17T03:00:00Z'))
        expect(skipped.results).toEqual([
            { name: 'daily-report', status: 'skipped', skippedReason: 'notDue', durationMs: 0 },
        ])
        expect(runCount).toBe(0)
        expect(memory.locks.size).toBe(0)

        const executed = await scheduler.handleTimer(timerEvent('2026-12-17T02:00:00Z'))
        expect(executed.results[0]?.status).toBe('executed')
        expect(runCount).toBe(1)
    })

    it('单任务失败被隔离且释放认领，后续任务继续执行', async () => {
        const clock = createClock()
        const memory = createMemoryLockStore(clock.now)
        let shouldFail = true
        let secondTaskRan = 0
        const scheduler = createScheduler({
            tasks: [
                {
                    name: 'order-reconcile',
                    intervalMs: 60_000,
                    run: (): void => {
                        if (shouldFail) {
                            throw Object.assign(new Error('对账失败\n伪造日志行'), { code: 'RECONCILE_FAILED' })
                        }
                    },
                },
                {
                    name: 'ai-task-recover',
                    intervalMs: 60_000,
                    run: (): void => { secondTaskRan += 1 },
                },
            ],
            lockStore: memory.store,
            now: clock.now,
        })
        const event = timerEvent('2026-12-17T02:00:00Z')

        const failed = await scheduler.handleTimer(event)
        expect(failed.ok).toBe(false)
        expect(failed.results[0]).toEqual({
            name: 'order-reconcile',
            status: 'failed',
            durationMs: 0,
            error: { code: 'RECONCILE_FAILED', message: '对账失败 伪造日志行' },
        })
        expect(failed.results[1]?.status).toBe('executed')
        expect(secondTaskRan).toBe(1)
        expect(memory.locks.has(`order-reconcile_${String(Date.parse('2026-12-17T02:00:00Z'))}`)).toBe(false)

        shouldFail = false
        const retried = await scheduler.handleTimer(event)
        expect(retried.ok).toBe(true)
        expect(retried.results[0]?.status).toBe('executed')
        expect(secondTaskRan).toBe(1)
    })

    it('认领存储异常按失败隔离，不影响后续任务', async () => {
        const clock = createClock()
        const base = createMemoryLockStore(clock.now)
        const lockStore: TaskLockStore = {
            tryAcquire: async (id, owner, expiresAt): Promise<boolean> => {
                if (id.startsWith('broken_')) throw new Error('锁存储不可用')
                return base.store.tryAcquire(id, owner, expiresAt)
            },
            release: base.store.release,
        }
        const scheduler = createScheduler({
            tasks: [
                { name: 'broken', intervalMs: 60_000, run: (): void => undefined },
                { name: 'healthy', intervalMs: 60_000, run: (): void => undefined },
            ],
            lockStore,
            now: clock.now,
        })

        const summary = await scheduler.handleTimer(timerEvent('2026-12-17T02:00:00Z'))

        expect(summary.ok).toBe(false)
        expect(summary.results[0]).toMatchObject({
            name: 'broken',
            status: 'failed',
            error: { code: 'LOCK_FAILED', message: '锁存储不可用' },
        })
        expect(summary.results[1]?.status).toBe('executed')
    })

    it('迟到事件的认领有效期至少覆盖一个任务周期', async () => {
        const clock = createClock(Date.parse('2026-12-17T05:00:00Z'))
        const memory = createMemoryLockStore(clock.now)
        const scheduler = createScheduler({
            tasks: [{ name: 'point-expire', intervalMs: 60_000, run: (): void => undefined }],
            lockStore: memory.store,
            now: clock.now,
        })

        await scheduler.handleTimer(timerEvent('2026-12-17T02:00:00Z'))

        const lock = memory.locks.get(`point-expire_${String(Date.parse('2026-12-17T02:00:00Z'))}`)
        expect(lock?.expiresAt).toBe(clock.now() + 60_000)
    })

    it('任务声明非法时构造期拒绝', () => {
        const clock = createClock()
        const memory = createMemoryLockStore(clock.now)
        const run = (): void => undefined

        expect(() => createScheduler({ tasks: [{ name: 'bad:name', intervalMs: 1000, run }], lockStore: memory.store })).toThrow('任务名不合法')
        expect(() => createScheduler({ tasks: [{ name: 'ok', intervalMs: 0, run }], lockStore: memory.store })).toThrow('intervalMs 必须是正数')
        expect(() => createScheduler({
            tasks: [{ name: 'dup', intervalMs: 1000, run }, { name: 'dup', intervalMs: 1000, run }],
            lockStore: memory.store,
        })).toThrow('任务名重复')
    })
})
