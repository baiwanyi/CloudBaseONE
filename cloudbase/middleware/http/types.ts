/**
 * 中间件 HTTP 层类型：平台事件/响应契约、归一化请求快照、分发结果与作用域基类。
 * 复用约定：只声明类型与接口，零运行时代码；新增云函数直接引用本文件，避免各自重复定义
 * 事件结构；请求与响应的序列化由 response.ts 统一负责，类型层不感知业务包络字段。
 * 关键约束：HttpEvent 的字段全部可选，取值一律经 unknown 收窄；DispatchResult 的 payload
 * 由业务决定，中间件只做 JSON 序列化，不得在中间件内写入业务字段。
 */

/** 云函数 HTTP 事件：字段按平台实际结构声明，可能缺失或为 undefined */
export interface HttpEvent {
    readonly httpMethod?: string
    readonly path?: string
    readonly headers?: Record<string, string | undefined>
    /** 平台实际使用的查询串字段名（与 queryStringParameters 等价） */
    readonly queryString?: Record<string, string | undefined>
    readonly body?: string | null
    readonly isBase64Encoded?: boolean
    readonly requestContext?: unknown
}

/** 云函数返回值：文本与二进制都经 statusCode + headers + body 承载 */
export interface HttpResponse {
    readonly statusCode: number
    readonly headers: Record<string, string>
    readonly body: string
    readonly isBase64Encoded: boolean
}

/** 归一化后的请求快照：路径已剥前缀、头键已转小写、请求体已按编码解码 */
export interface CloudFunctionRequest {
    readonly event: unknown
    readonly requestId: string
    readonly startedAt: number
    /** 已转大写的 HTTP 方法 */
    readonly method: string
    /** 去掉查询串、未剥前缀的原始路径 */
    readonly rawPath: string
    /** 去掉查询串并剥掉 pathPrefix 后的路径，供路由匹配 */
    readonly path: string
    /** 头键统一小写；保持可变，兼容业务在解析阶段写入标记（如动作不一致） */
    headers: Record<string, string>
    readonly query: Record<string, string>
    readonly rawBody: string
    readonly bodyBytes: number
    /** 请求体摘要：由业务注入的 digestBody 计算，未注入时为空串 */
    readonly bodyDigest: string
    readonly clientIp: string | null
}

/** 分发产物：状态码与业务载荷分离，出口只负责序列化 */
export interface DispatchResult<TPayload = unknown> {
    readonly status: number
    readonly payload: TPayload
}

/**
 * 请求作用域基类：入口工厂在分发前回填的公共字段。
 * 业务作用域通过扩展本接口获得统一字段，避免各函数重复声明 requestId / 体积 / 来源 IP。
 */
export interface RequestScopeBase {
    requestId: string
    startedAt: number
    clientIp: string | null
    bodyBytes: number
    bodyDigest: string
}
