/**
 * 公众号日志适配层：把公众号集合、保留期、错误码类型与降级文案注入通用持久化日志引擎。
 * 复用约定：批量入队、定时刷出、脱敏、TTL 与失败降级全部复用 middleware 的 createPersistentLogger，
 * 本文件只负责绑定公众号集合常量、配置保留期与文案，并保留公众号侧告警的便捷封装；
 * 审计与告警同步写入，请求日志在响应后批量刷出。
 * 关键约束：绝不写入 access_token、AppSecret、clientSecret、请求体正文与完整请求头——
 * 正文可能含未发布文章，一旦入库即成为新的泄露面。
 */
import { getConfig } from './config'
import { COLLECTIONS, FLUSH_BATCH_SIZE, FLUSH_INTERVAL_MS, MS_PER_DAY } from './constants'
import { MSG } from './messageTexts'
import { insertDoc } from './repository'
import type { ErrorCode, EventLogInput, RequestLogInput } from '../types'
import { createPersistentLogger } from '../../../packages/runtime/src/middleware'
import { createRequestId } from '../../../packages/wechat-auth/src/crypto'

/** 通用日志引擎实例：注入公众号集合、保留期与批次参数 */
const logger = createPersistentLogger<ErrorCode>({
    writer: {
        write: async (id, record) => {
            await insertDoc(COLLECTIONS.logs, id, record)
        },
    },
    batchSize: FLUSH_BATCH_SIZE,
    flushIntervalMs: FLUSH_INTERVAL_MS,
    retentionMs: () => getConfig().logRetentionDays * MS_PER_DAY,
    fallbackLabel: (requestId) => MSG.logger.writeback(requestId),
    createId: createRequestId,
})

/** 请求日志入队：达到条数立即刷出，否则定时刷出 */
export const logRequest: (input: RequestLogInput) => void = logger.logRequest

/** 刷出待写日志：一次取走当前批次，写入失败只影响该批次 */
export const flushLogs: () => Promise<void> = logger.flush

/** 审计与告警事件：同步写入，不参与批量 */
export const logEvent: (input: EventLogInput) => Promise<void> = logger.logEvent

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
export const resetLogQueue: () => void = logger.reset
