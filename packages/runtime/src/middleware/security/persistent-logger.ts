/**
 * 通用持久化日志引擎：批量入队、定时刷出、文本脱敏、TTL 计算与失败降级。
 * 复用约定：本模块只实现与业务无关的日志编排——记录组装由调用方提供的字段构造器完成，
 * 落库通过注入的 writer，保留期由注入函数按运行时配置返回；错误码类型以泛型透传。
 * 关键约束：调用方不得把请求体正文、令牌与完整请求头放进 detail；写库失败只降级到 console，
 * 绝不向业务链路传播；定时器不阻止实例退出，reset 仅供测试清空待刷队列。
 */

import { createRequestId } from './crypto'
import { runSideEffectSafely } from './fail-safe'
import { sanitizeText } from './sanitize'

/** 日志事件类型 */
export type LogEventType = 'request' | 'audit' | 'alert'

/** 持久化日志记录：字段由调用方构造，本模块只规定主键与时间字段 */
export interface PersistentLogRecord<TErrorCode extends string = string> {
    readonly _id: string
    readonly requestId: string
    readonly eventType: LogEventType
    readonly clientId: string | null
    readonly account: string | null
    readonly action: string | null
    readonly ok: boolean
    readonly errcode: number | null
    readonly errorCode: TErrorCode | null
    readonly httpStatus: number
    readonly durationMs: number
    readonly attempts: number
    readonly tokenRefreshed: boolean
    readonly bodyBytes: number
    readonly bodyDigest: string
    readonly clientIp: string | null
    readonly actionMismatch: boolean
    readonly detail: string | null
    readonly createdAt: number
    readonly expireAt: number
}

/** 请求日志入参：除主键与过期时间外的全部字段 */
export type LogInput<TErrorCode extends string = string> = Omit<PersistentLogRecord<TErrorCode>, '_id' | 'expireAt'>

/** 审计与告警事件入参 */
export interface EventLogInput {
    readonly eventType: Extract<LogEventType, 'audit' | 'alert'>
    readonly requestId: string
    readonly clientId: string | null
    readonly account: string | null
    readonly action: string | null
    readonly clientIp: string | null
    readonly detail: string
}

/** 日志写入适配器：由业务注入，中间件不依赖具体数据库驱动 */
export interface LogWriter {
    readonly write: (id: string, record: Record<string, unknown>) => Promise<void>
}

/** 持久化日志工厂选项 */
export interface PersistentLoggerOptions {
    readonly writer: LogWriter
    readonly batchSize: number
    readonly flushIntervalMs: number
    /** 保留期毫秒数：按运行时配置返回，供 expireAt 计算 */
    readonly retentionMs: () => number
    /** 降级日志标签：只带请求标识，不把用户可控字段带进 console */
    readonly fallbackLabel: (requestId: string) => string
    /** 记录主键生成器：缺省为中间件 createRequestId */
    readonly createId?: () => string
}

/** 持久化日志能力 */
export interface PersistentLogger<TErrorCode extends string = string> {
    readonly logRequest: (input: LogInput<TErrorCode>) => void
    readonly flush: () => Promise<void>
    readonly logEvent: (input: EventLogInput) => Promise<void>
    readonly reset: () => void
}

/** 组装一条日志记录：createdAt 与 expireAt 统一由本模块生成，避免各业务口径漂移 */
function buildRecord<TErrorCode extends string>(
    options: PersistentLoggerOptions,
    createId: () => string,
    eventType: LogEventType,
    input: Omit<LogInput<TErrorCode>, 'eventType' | 'createdAt'> & { readonly requestId: string },
): PersistentLogRecord<TErrorCode> {
    const createdAt = Date.now()
    return {
        _id: createId(),
        requestId: input.requestId,
        eventType,
        clientId: input.clientId,
        account: input.account,
        action: input.action,
        ok: input.ok,
        errcode: input.errcode,
        errorCode: input.errorCode,
        httpStatus: input.httpStatus,
        durationMs: input.durationMs,
        attempts: input.attempts,
        tokenRefreshed: input.tokenRefreshed,
        bodyBytes: input.bodyBytes,
        bodyDigest: input.bodyDigest,
        clientIp: input.clientIp,
        actionMismatch: input.actionMismatch,
        detail: input.detail === null ? null : sanitizeText(input.detail),
        createdAt,
        expireAt: createdAt + options.retentionMs(),
    }
}

/** 创建持久化日志器：请求日志异步批量落库，审计与告警同步写入 */
export function createPersistentLogger<TErrorCode extends string = string>(
    options: PersistentLoggerOptions,
): PersistentLogger<TErrorCode> {
    const createId = options.createId ?? createRequestId
    const pending: PersistentLogRecord<TErrorCode>[] = []
    let flushTimer: NodeJS.Timeout | null = null

    async function writeRecord(record: PersistentLogRecord<TErrorCode>): Promise<void> {
        const payload: Record<string, unknown> = { ...record }
        delete payload['_id']
        await runSideEffectSafely(options.fallbackLabel(record.requestId), async () => {
            await options.writer.write(record._id, payload)
        })
    }

    async function flush(): Promise<void> {
        if (pending.length === 0) {
            return
        }
        const batch = pending.splice(0, pending.length)
        for (const record of batch) {
            await writeRecord(record)
        }
    }

    function logRequest(input: LogInput<TErrorCode>): void {
        pending.push(buildRecord(options, createId, input.eventType, input))
        if (pending.length >= options.batchSize) {
            void flush()
            return
        }
        if (flushTimer === null) {
            flushTimer = setTimeout(() => {
                flushTimer = null
                void flush()
            }, options.flushIntervalMs)
            flushTimer.unref()
        }
    }

    async function logEvent(input: EventLogInput): Promise<void> {
        const record = buildRecord<TErrorCode>(options, createId, input.eventType, {
            requestId: input.requestId,
            clientId: input.clientId,
            account: input.account,
            action: input.action,
            ok: input.eventType === 'audit',
            errcode: null,
            errorCode: null,
            httpStatus: input.eventType === 'audit' ? 200 : 0,
            durationMs: 0,
            attempts: 0,
            tokenRefreshed: false,
            bodyBytes: 0,
            bodyDigest: '',
            clientIp: input.clientIp,
            actionMismatch: false,
            detail: input.detail,
        })
        await writeRecord(record)
    }

    return {
        logRequest,
        flush,
        logEvent,
        reset: (): void => {
            pending.length = 0
            if (flushTimer !== null) {
                clearTimeout(flushTimer)
                flushTimer = null
            }
        },
    }
}
