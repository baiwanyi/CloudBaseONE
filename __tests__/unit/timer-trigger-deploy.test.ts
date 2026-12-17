/**
 * 定时触发器部署辅助单元测试：根配置期望解析、fn detail 响应解析、差异计算与命令执行。
 * 复用约定：被测模块是 scripts/deploy/lib 下的 ESM 纯函数，通过注入 run 回调验证 CLI 命令序列，
 * 不调用真实 tcb CLI、不访问云端。
 * 关键约束：只管理 timer 触发器；同名 cron 变更必须先删后建；删除失败时跳过同名创建；
 * 详情结构不符与配置缺字段必须抛错，不得静默按空列表处理。
 */
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

type TimerPlan = { name: string, schedule: string }

type TimerDeployModule = {
    readTimerTriggerPlans: (rootConfig: unknown) => Map<string, TimerPlan[]>
    parseDetailTimerTriggers: (detail: unknown, functionName: string) => TimerPlan[]
    normalizeCron: (expression: string) => string
    diffTimerTriggers: (existing: readonly TimerPlan[], expected: readonly TimerPlan[]) => {
        deletes: string[]
        creates: TimerPlan[]
        kept: TimerPlan[]
    }
    applyTimerTriggerDiff: (options: {
        functionName: string
        envId: string
        existing: readonly TimerPlan[]
        expected: readonly TimerPlan[]
        run: (args: string[]) => boolean | Promise<boolean>
    }) => Promise<{ ok: boolean, created: string[], deleted: string[], kept: string[] }>
}

const require = createRequire(import.meta.url)
const timerTriggers = require('../../scripts/deploy/lib/timer-triggers.mjs') as TimerDeployModule

describe('readTimerTriggerPlans', () => {
    it('按函数名提取 timer 触发器期望，忽略非 timer 条目', () => {
        const plans = timerTriggers.readTimerTriggerPlans({
            functions: [
                { name: 'jobs', triggers: [{ name: 'every-minute', type: 'timer', config: '0 */1 * * * * *' }] },
                { name: 'api', triggers: [{ name: 'api', type: 'http', config: '/' }] },
                { name: 'worker' },
            ],
        })

        expect(plans.get('jobs')).toEqual([{ name: 'every-minute', schedule: '0 */1 * * * * *' }])
        expect(plans.get('api')).toEqual([])
        expect(plans.get('worker')).toEqual([])
    })

    it('根配置结构异常或 timer 配置缺字段时抛错', () => {
        expect(() => timerTriggers.readTimerTriggerPlans(null)).toThrow('根 cloudbaserc.json 结构不完整')
        expect(() => timerTriggers.readTimerTriggerPlans({
            functions: [{ name: 'jobs', triggers: [{ name: 'every-minute', type: 'timer' }] }],
        })).toThrow('缺少 name 或 config')
    })
})

describe('parseDetailTimerTriggers', () => {
    it('只返回 timer 类型触发器，忽略大小写差异', () => {
        const timers = timerTriggers.parseDetailTimerTriggers({
            Triggers: [
                { TriggerName: 'every-minute', Type: 'Timer', TriggerDesc: '0 */1 * * * * *' },
                { TriggerName: 'other', Type: 'http', TriggerDesc: '/' },
            ],
        }, 'jobs')

        expect(timers).toEqual([{ name: 'every-minute', schedule: '0 */1 * * * * *' }])
    })

    it('详情非对象或 timer 条目缺字段时抛错', () => {
        expect(() => timerTriggers.parseDetailTimerTriggers([], 'jobs')).toThrow('详情结构无法识别')
        expect(() => timerTriggers.parseDetailTimerTriggers({
            Triggers: [{ TriggerName: 'x', Type: 'timer' }],
        }, 'jobs')).toThrow('定时触发器结构无法识别')
    })
})

describe('diffTimerTriggers', () => {
    it('计算保留、创建、删除并容忍空白差异', () => {
        const diff = timerTriggers.diffTimerTriggers(
            [
                { name: 'same', schedule: '0   */1 * * * * *' },
                { name: 'changed', schedule: '0 0 2 * * * *' },
                { name: 'removed', schedule: '0 0 3 * * * *' },
            ],
            [
                { name: 'same', schedule: '0 */1 * * * * *' },
                { name: 'changed', schedule: '0 0 4 * * * *' },
                { name: 'added', schedule: '0 0 5 * * * *' },
            ],
        )

        expect(diff.kept).toEqual([{ name: 'same', schedule: '0 */1 * * * * *' }])
        expect(diff.deletes.sort()).toEqual(['changed', 'removed'])
        expect(diff.creates).toEqual([
            { name: 'changed', schedule: '0 0 4 * * * *' },
            { name: 'added', schedule: '0 0 5 * * * *' },
        ])
    })

    it('cron 归一仅合并空白', () => {
        expect(timerTriggers.normalizeCron(' 0  0 2 * * * * ')).toBe('0 0 2 * * * *')
    })
})

describe('applyTimerTriggerDiff', () => {
    it('先删后建并按命名参数调用 CLI', async () => {
        const calls: string[][] = []
        const summary = await timerTriggers.applyTimerTriggerDiff({
            functionName: 'jobs',
            envId: 'env-1',
            existing: [{ name: 'old', schedule: '0 0 1 * * * *' }],
            expected: [{ name: 'new', schedule: '0 0 2 * * * *' }],
            run: (args): boolean => {
                calls.push(args)
                return true
            },
        })

        expect(summary).toEqual({ ok: true, created: ['new'], deleted: ['old'], kept: [] })
        expect(calls).toEqual([
            ['fn', 'trigger', 'delete', 'jobs', 'old', '-e', 'env-1'],
            ['fn', 'trigger', 'create', 'jobs', '--trigger-name', 'new', '--cron', '0 0 2 * * * *', '-e', 'env-1'],
        ])
    })

    it('同名触发器 cron 变更时删除后创建', async () => {
        const calls: string[][] = []
        const summary = await timerTriggers.applyTimerTriggerDiff({
            functionName: 'jobs',
            envId: 'env-1',
            existing: [{ name: 'tick', schedule: '0 0 1 * * * *' }],
            expected: [{ name: 'tick', schedule: '0 0 2 * * * *' }],
            run: (args): boolean => {
                calls.push(args)
                return true
            },
        })

        expect(summary).toEqual({ ok: true, created: ['tick'], deleted: ['tick'], kept: [] })
        expect(calls.map((args) => args[2])).toEqual(['delete', 'create'])
    })

    it('删除失败时记录失败并跳过同名创建，其余触发器继续处理', async () => {
        const calls: string[][] = []
        const summary = await timerTriggers.applyTimerTriggerDiff({
            functionName: 'jobs',
            envId: 'env-1',
            existing: [
                { name: 'removed', schedule: '0 0 1 * * * *' },
                { name: 'changed', schedule: '0 0 1 * * * *' },
            ],
            expected: [
                { name: 'changed', schedule: '0 0 2 * * * *' },
                { name: 'added', schedule: '0 0 3 * * * *' },
            ],
            run: (args): boolean => {
                calls.push(args)
                if (args[2] === 'delete' && args[4] === 'changed') return false
                return true
            },
        })

        expect(summary.ok).toBe(false)
        expect(summary.deleted).toEqual(['removed'])
        expect(summary.created).toEqual(['added'])
        expect(calls.some((args) => args[2] === 'create' && args.includes('changed'))).toBe(false)
    })
})
