/**
 * 日志与可观测：请求日志异步批量落库，审计与告警事件同步写入，字段一律脱敏。
 * 复用约定：日志文本脱敏复用 `cloudbase/middleware` 的 sanitizeText（控制字符剔除与截断），
 * 落库失败降级复用同模块的副作用安全执行工具；请求日志在响应发出之后批量刷出
 * （每 20 条或每 2 秒），不计入请求延迟；审计（名单变更、管理脚本）与告警即时写入，不参与批量。
 * 关键约束：绝不写入 access_token、AppSecret、clientSecret、请求体正文与完整请求头——
 * 正文可能含未发布文章，一旦入库即成为新的泄露面。
 */
import { getConfig } from './config'
import { COLLECTIONS, FLUSH_BATCH_SIZE, FLUSH_INTERVAL_MS, MS_PER_DAY } from './constants'
import { MSG } from './messageTexts'
import { insertDoc } from './repository'
import type { EventLogInput, LogEventType, LogRecord, RequestLogInput } from '../types'
import { runSideEffectSafely, sanitizeText } from '../../../packages/runtime/src/middleware'
import { createRequestId } from '../../../packages/wechat-auth/src/crypto'

/** 待刷出的请求日志 */
const pendingLogs: LogRecord[] = []

let flushTimer: NodeJS.Timeout | null = null

/** 计算过期时间：日志保留期由配置决定 */
function expireAtFrom(createdAt: number): number {
    return createdAt + getConfig().logRetentionDays * MS_PER_DAY
}

/** 组装一条日志记录 */
function buildRecord(eventType: LogEventType, input: Partial<LogRecord> & { requestId: string }): LogRecord {
    const createdAt = Date.now()
    return {
        _id: createRequestId(),
        requestId: input.requestId,
        eventType,
        clientId: input.clientId ?? null,
        account: input.account ?? null,
        action: input.action ?? null,
        ok: input.ok ?? false,
        errcode: input.errcode ?? null,
        errorCode: input.errorCode ?? null,
        httpStatus: input.httpStatus ?? 0,
        durationMs: input.durationMs ?? 0,
        attempts: input.attempts ?? 0,
        tokenRefreshed: input.tokenRefreshed ?? false,
        bodyBytes: input.bodyBytes ?? 0,
        bodyDigest: input.bodyDigest ?? '',
        clientIp: input.clientIp ?? null,
        actionMismatch: input.actionMismatch ?? false,
        detail: input.detail === null || input.detail === undefined ? null : sanitizeText(input.detail),
        createdAt,
        expireAt: expireAtFrom(createdAt),
    }
}

/** 写一条日志：失败降级到 console，不能因为日志写不进去而影响业务响应 */
async function writeRecord(record: LogRecord): Promise<void> {
    const payload: Record<string, unknown> = { ...record }
    delete payload['_id']
    // 标签只带请求标识，不把用户可控的 action / detail 写进降级日志
    await runSideEffectSafely(MSG.logger.writeback(record.requestId), async () => {
        await insertDoc(COLLECTIONS.logs, record._id, payload)
    })
}

/** 请求日志入队：达到条数立即刷出，否则 2 秒后刷出 */
export function logRequest(input: RequestLogInput): void {
    pendingLogs.push(buildRecord('request', input))
    if (pendingLogs.length >= FLUSH_BATCH_SIZE) {
        void flushLogs()
        return
    }
    if (flushTimer === null) {
        flushTimer = setTimeout(() => {
            flushTimer = null
            void flushLogs()
        }, FLUSH_INTERVAL_MS)
        // 定时器不应阻止实例退出
        flushTimer.unref()
    }
}

/** 刷出待写日志：一次取走当前批次，写入失败只影响该批次 */
export async function flushLogs(): Promise<void> {
    if (pendingLogs.length === 0) {
        return
    }
    const batch = pendingLogs.splice(0, pendingLogs.length)
    for (const record of batch) {
        await writeRecord(record)
    }
}

/** 审计与告警事件：同步写入，不参与批量 */
export async function logEvent(input: EventLogInput): Promise<void> {
    const record = buildRecord(input.eventType, {
        requestId: input.requestId,
        clientId: input.clientId,
        account: input.account,
        action: input.action,
        clientIp: input.clientIp,
        ok: input.eventType === 'audit',
        httpStatus: input.eventType === 'audit' ? 200 : 0,
        detail: input.detail,
    })
    await writeRecord(record)
}

/** 告警事件：需要人工介入的情况（幂等占位超时、缓存兜底生效、配置非法等） */
export async function logAlert(
    requestId: string,
    detail: string,
    context: { clientId?: string | null; account?: string | null; action?: string | null; clientIp?: string | null } = {},
): Promise<void> {
    await logEvent({
        eventType: 'alert',
        requestId,
        clientId: context.clientId ?? null,
        account: context.account ?? null,
        action: context.action ?? null,
        clientIp: context.clientIp ?? null,
        detail,
    })
}

/** 仅供测试清空待刷出队列 */
export function resetLogQueue(): void {
    pendingLogs.length = 0
    if (flushTimer !== null) {
        clearTimeout(flushTimer)
        flushTimer = null
    }
}
