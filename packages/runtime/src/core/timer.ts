/**
 * 定时触发器事件识别与归一：把平台 Timer 事件收窄为调度器可用的结构化快照。
 * 复用约定：事件形状固定为平台文档的 Type=Timer / TriggerName / Time / Message，
 * 时间解析为毫秒时间戳，消息保留原始字符串；不读环境变量、不访问网络。
 * 关键约束：非 Timer 事件与缺失字段一律抛 TimerEventError，不静默放行；
 * Time 必须带时区（Z 或 ±hh:mm），避免被解析成本地时间导致调度窗口漂移。
 */

/** 定时事件格式错误：调用方据此区分事件类型不符与任务执行失败 */
export class TimerEventError extends Error {
    public constructor(message: string) {
        super(message)
        this.name = 'TimerEventError'
    }
}

/** 归一侧的定时事件快照 */
export interface TimerEvent {
    /** 触发器名称：来自平台配置，必须为非空字符串 */
    readonly triggerName: string
    /** 计划触发时间（毫秒时间戳） */
    readonly scheduledAt: number
    /** 平台原始时间文本（ISO 8601，带时区） */
    readonly scheduledTime: string
    /** 触发器消息，未配置时为空串 */
    readonly message: string
}

/** 带时区的 ISO 8601 时间：必须包含 T 与 Z 或 ±hh:mm 偏移 */
const ISO_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u

/** 判断是否为普通对象 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 判断事件是否为平台定时触发器事件 */
export function isTimerEvent(event: unknown): boolean {
    return isRecord(event) && event['Type'] === 'Timer'
}

/**
 * 归一平台定时触发器事件。
 * @param event 云函数入口收到的事件
 * @returns 定时事件快照
 * @throws TimerEventError 事件不是 Timer 或字段缺失、时间不合法时抛出
 */
export function normalizeTimerEvent(event: unknown): TimerEvent {
    if (!isRecord(event) || event['Type'] !== 'Timer') {
        throw new TimerEventError('事件不是定时触发器格式')
    }
    const triggerName = event['TriggerName']
    if (typeof triggerName !== 'string' || triggerName.length === 0) {
        throw new TimerEventError('定时触发器事件缺少 TriggerName')
    }
    const time = event['Time']
    if (typeof time !== 'string' || !ISO_TIME_PATTERN.test(time)) {
        throw new TimerEventError('定时触发器事件 Time 缺失或不是带时区的 ISO 时间')
    }
    const scheduledAt = Date.parse(time)
    if (!Number.isFinite(scheduledAt)) {
        throw new TimerEventError('定时触发器事件 Time 无法解析')
    }
    const message = event['Message']
    return {
        triggerName,
        scheduledAt,
        scheduledTime: time,
        message: typeof message === 'string' ? message : '',
    }
}
