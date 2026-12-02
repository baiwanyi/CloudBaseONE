/**
 * 配额时间窗口：东八区日键、次日 TTL 与限流重试间隔的纯计算。
 * 复用约定：只依赖 constants 的静态值与 types 的类型，无副作用、不读外部状态；
 * admission 负责扣减状态机，本模块只回答「当前属于哪一天、额度何时重置、429 等多久」。
 * 关键约束：nextDayExpiry 在次日 0 点基础上多留 1 小时，覆盖执行途中跨零点残留的预留记录。
 */
import { MS_PER_DAY, TIMEZONE_OFFSET_MS } from './constants'
import type { QuotaTier } from '../types'

/** 按东八区取日期键 YYYY-MM-DD */
export function dayKey(now: number): string {
    const shifted = new Date(now + TIMEZONE_OFFSET_MS)
    const year = shifted.getUTCFullYear()
    const month = `${shifted.getUTCMonth() + 1}`.padStart(2, '0')
    const day = `${shifted.getUTCDate()}`.padStart(2, '0')
    return `${year}-${month}-${day}`
}

/** 次日 0 点（东八区）后 1 小时的时间戳：预留记录的 TTL，覆盖执行途中被终止的残留 */
export function nextDayExpiry(now: number): number {
    const shifted = now + TIMEZONE_OFFSET_MS
    const dayStart = Math.floor(shifted / MS_PER_DAY) * MS_PER_DAY
    return dayStart + MS_PER_DAY + 3600_000 - TIMEZONE_OFFSET_MS
}

/** 距离次日 0 点的秒数：用于 429 的 retryAfterSeconds */
export function secondsUntilNextDay(now: number): number {
    const remaining = nextDayExpiry(now) - 3600_000 - now
    return Math.max(Math.ceil(remaining / 1000), 60)
}

/** 配额主计数键 */
export function quotaId(clientId: string, tier: QuotaTier, now: number): string {
    return `${clientId}:${dayKey(now)}:${tier}`
}
