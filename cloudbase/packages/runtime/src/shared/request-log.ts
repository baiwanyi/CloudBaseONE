/**
 * 轻量结构化请求日志：单行 JSON 输出，供无落库需求的云函数（如健康检查）使用。
 * 复用约定：字段固定为 requestId / status / ok / durationMs / errorCode，
 * 由 createConsoleRequestLogger 生成带函数标签的记录器，便于云日志按 scope 过滤。
 * 关键约束：只允许写固定标量字段——不得写入请求体、请求头、令牌与任何环境变量取值；
 * 需要批量落库与审计的云函数应自行实现落库日志，本模块不承担持久化。
 */

/** 一条请求日志：字段固定，避免日志成为新的信息泄露面 */
export interface RequestLogEntry {
    readonly requestId: string
    readonly status: number
    readonly ok: boolean
    readonly durationMs: number
    readonly errorCode: string | null
}

/** 请求日志记录器 */
export type RequestLogger = (entry: RequestLogEntry) => void

/** 创建控制台记录器：输出单行 JSON，scope 用于区分函数与来源 */
export function createConsoleRequestLogger(
    scope: string,
    sink: Pick<Console, 'log'> = console,
): RequestLogger {
    return (entry: RequestLogEntry): void => {
        sink.log(JSON.stringify({ scope, ...entry }))
    }
}
