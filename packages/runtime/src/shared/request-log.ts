/**
 * 轻量结构化请求日志：单行 JSON 输出，字段供控制台与业务落库日志共用。
 * 复用约定：字段固定为 requestId / status / ok / durationMs / errorCode 及来源、动作、方法、路径，
 * 由 createConsoleRequestLogger 生成带函数标签的记录器，便于云日志按 scope 过滤。
 * 关键约束：只允许写固定标量字段——不得写入请求体、请求头、令牌与任何环境变量取值；
 * 落库持久化由各云函数自行实现，本模块只提供字段契约与控制台输出。
 */

/** 一条请求日志：字段固定，避免日志成为新的信息泄露面 */
export interface RequestLogEntry {
    readonly requestId: string
    readonly status: number
    readonly ok: boolean
    readonly durationMs: number
    readonly errorCode: string | null
    /** 网关来源 IP，解析失败为 null */
    readonly clientIp: string | null
    /** 已鉴权的客户端标识，未鉴权为 null */
    readonly clientId: string | null
    /** 业务动作名，无动作时为空串 */
    readonly action: string
    /** 归一化 HTTP 方法，解析失败为空串 */
    readonly method: string
    /** 剥前缀后的路径，解析失败为空串 */
    readonly path: string
    /** 请求体 UTF-8 字节数 */
    readonly bodyBytes: number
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
