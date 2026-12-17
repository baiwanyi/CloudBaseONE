/**
 * 定时任务调度辅助：按时间窗口判定、分布式时间片认领、单任务失败隔离与执行摘要返回。
 * 复用约定：事件归一取自 timer，锁存储由调用方注入（PG Store 提供适配器），
 * 任务名、时间片与应执行谓词由业务声明；本模块不读环境变量、不绑定具体数据库。
 * 关键约束：同一任务同一时间片只能成功执行一次，时间片键为「任务名_时间片起点」；
 * 认领成功后记录保留到时间片结束用于幂等防重，执行失败才释放认领允许同片重试；
 * 单个任务失败不得影响后续任务，错误摘要经脱敏截断后写入结果；
 * 任务本身仍需幂等——执行跨越时间片边界时可能被下一时间片的实例再次进入。
 */
import { normalizeTimerEvent, type TimerEvent } from './timer'
import { createRequestId } from '../middleware/security/crypto'
import { runSideEffectSafely } from '../middleware/security/fail-safe'
import { sanitizeText } from '../middleware/security/sanitize'

/** 任务名白名单：用于拼装存储主键，避免冒号等分隔符进入平台受限的键空间 */
const TASK_NAME_PATTERN = /^[A-Za-z0-9_-]+$/u

/** 时间片认领存储适配器：由调用方注入，方法语义与 PG 键值 Store 对齐 */
export interface TaskLockStore {
    /** 记录不存在或已过期时创建并返回 true，记录中保存 owner 供条件释放 */
    readonly tryAcquire: (id: string, owner: string, expiresAt: number) => Promise<boolean>
    /** 条件删除：仅当记录仍属于 owner 时删除，返回是否删除成功 */
    readonly release: (id: string, owner: string) => Promise<boolean>
}

/** 任务执行上下文 */
export interface TaskContext {
    readonly name: string
    readonly triggerName: string
    /** 本次触发计划时间（毫秒） */
    readonly scheduledAt: number
    /** 所属时间片起点（毫秒），按 intervalMs 向下取整 */
    readonly slot: number
}

/** 一个可调度任务 */
export interface ScheduledTask {
    /** 任务名：仅允许字母、数字、下划线与连字符，同名任务禁止重复声明 */
    readonly name: string
    /** 最小执行间隔：派生时间片与认领有效期，必须是正数（毫秒） */
    readonly intervalMs: number
    /** 时间窗口判定：缺省表示每次触发都应执行；返回 false 记为 notDue 跳过 */
    readonly shouldRun?: (scheduledAt: number) => boolean
    /** 任务主体：抛错由调度器隔离为 failed 结果 */
    readonly run: (context: TaskContext) => void | Promise<void>
}

/** 调度器选项 */
export interface SchedulerOptions {
    readonly tasks: readonly ScheduledTask[]
    readonly lockStore: TaskLockStore
    readonly now?: () => number
}

/** 任务结果状态 */
export type TaskStatus = 'executed' | 'skipped' | 'failed'

/** 跳过原因：窗口未命中或时间片已被认领 */
export type TaskSkipReason = 'notDue' | 'locked'

/** 失败摘要：只含归一错误码与脱敏消息，不含堆栈 */
export interface TaskFailure {
    readonly code: string
    readonly message: string
}

/** 单个任务的执行结果 */
export interface TaskResult {
    readonly name: string
    readonly status: TaskStatus
    readonly durationMs: number
    readonly skippedReason?: TaskSkipReason
    readonly error?: TaskFailure
}

/** 一次定时触发的执行摘要 */
export interface SchedulerSummary {
    readonly triggerName: string
    readonly scheduledAt: number
    readonly startedAt: number
    readonly durationMs: number
    readonly results: readonly TaskResult[]
    /** 所有任务均未失败时为 true */
    readonly ok: boolean
}

/** 调度器能力 */
export interface Scheduler {
    readonly handleTimer: (event: unknown) => Promise<SchedulerSummary>
}

/** 读取错误码：仅取短码字段，不从错误文本推断 */
function readErrorCode(error: unknown): string | null {
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
        return error.code
    }
    return null
}

/** 构造脱敏后的失败摘要 */
function toFailure(error: unknown, fallbackCode: string): TaskFailure {
    const code = readErrorCode(error) ?? fallbackCode
    const message = error instanceof Error ? sanitizeText(error.message) : ''
    return { code, message: message.length > 0 ? message : '任务执行失败' }
}

/** 校验任务声明：非法任务名、非正间隔与重名在构造期暴露 */
function assertTasksValid(tasks: readonly ScheduledTask[]): void {
    const names = new Set<string>()
    for (const task of tasks) {
        if (!TASK_NAME_PATTERN.test(task.name)) {
            throw new Error(`任务名不合法：${task.name}`)
        }
        if (!Number.isFinite(task.intervalMs) || task.intervalMs <= 0) {
            throw new Error(`任务 ${task.name} 的 intervalMs 必须是正数`)
        }
        if (names.has(task.name)) {
            throw new Error(`任务名重复：${task.name}`)
        }
        names.add(task.name)
    }
}

/**
 * 创建定时任务调度器。
 * @param options 任务声明、锁存储与可选时钟
 * @returns 接收定时触发器事件的调度能力
 */
export function createScheduler(options: SchedulerOptions): Scheduler {
    assertTasksValid(options.tasks)
    const clock = options.now ?? ((): number => Date.now())
    const { tasks, lockStore } = options

    /** 执行单个任务：窗口判定 → 认领时间片 → 执行 → 结果归一，异常一律隔离 */
    async function runTask(task: ScheduledTask, timer: TimerEvent, owner: string): Promise<TaskResult> {
        if (task.shouldRun !== undefined && !task.shouldRun(timer.scheduledAt)) {
            return { name: task.name, status: 'skipped', skippedReason: 'notDue', durationMs: 0 }
        }
        const slot = Math.floor(timer.scheduledAt / task.intervalMs) * task.intervalMs
        const lockId = `${task.name}_${String(slot)}`
        const startedAt = clock()
        // 认领保留到时间片结束，并从认领时刻起至少覆盖一个周期，避免迟到的历史事件拿到已过期锁
        const expiresAt = Math.max(slot + task.intervalMs, startedAt + task.intervalMs)
        let isAcquired: boolean
        try {
            isAcquired = await lockStore.tryAcquire(lockId, owner, expiresAt)
        } catch (error) {
            return { name: task.name, status: 'failed', durationMs: clock() - startedAt, error: toFailure(error, 'LOCK_FAILED') }
        }
        if (!isAcquired) {
            return { name: task.name, status: 'skipped', skippedReason: 'locked', durationMs: clock() - startedAt }
        }
        try {
            await task.run({
                name: task.name,
                triggerName: timer.triggerName,
                scheduledAt: timer.scheduledAt,
                slot,
            })
            return { name: task.name, status: 'executed', durationMs: clock() - startedAt }
        } catch (error) {
            await runSideEffectSafely('scheduler-release', async (): Promise<void> => {
                await lockStore.release(lockId, owner)
            })
            return { name: task.name, status: 'failed', durationMs: clock() - startedAt, error: toFailure(error, 'TASK_FAILED') }
        }
    }

    /** 处理一次定时触发：逐任务隔离执行并汇总结果 */
    async function handleTimer(event: unknown): Promise<SchedulerSummary> {
        const timer = normalizeTimerEvent(event)
        const startedAt = clock()
        const owner = createRequestId()
        const results: TaskResult[] = []
        for (const task of tasks) {
            results.push(await runTask(task, timer, owner))
        }
        const durationMs = clock() - startedAt
        return {
            triggerName: timer.triggerName,
            scheduledAt: timer.scheduledAt,
            startedAt,
            durationMs,
            results,
            ok: results.every((result) => result.status !== 'failed'),
        }
    }

    return { handleTimer }
}
