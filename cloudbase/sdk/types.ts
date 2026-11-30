/**
 * CloudBase SDK 公共类型契约。
 * 复用约定：所有模块共享本文件的配置、结果、错误与各能力 DTO，命名对齐官方 Web v3 文档。
 * 关键约束：外部返回一律先落入未知类型，再由类型守卫收窄，禁止信任 SDK 的宽松 any 声明。
 */

// ── 初始化配置 ──

/** CloudBase 初始化配置（对齐 @cloudbase/js-sdk v3 的 init 入参） */
export interface CloudBaseConfig {
    /** 环境 ID（必填） */
    env: string
    /** Publishable Key，前端免密访问使用 */
    accessKey?: string
    /** 腾讯云 SecretId，服务端使用 */
    secretId?: string
    /** 腾讯云 SecretKey，服务端使用 */
    secretKey?: string
    /** 地域，默认 ap-shanghai */
    region?: string
    /** 接入模式：GATEWAY 走官方网关（推荐），CLOUD_API 为旧路径 */
    endPointMode?: 'GATEWAY' | 'CLOUD_API'
    /** 请求超时毫秒数 */
    timeout?: number
    /** 错误信息语言 */
    lang?: 'zh-CN' | 'en-US'
    /** 认证行为配置 */
    auth?: {
        /** 是否自动解析 URL 中的 OAuth 回调会话 */
        detectSessionInUrl?: boolean
        /** 会话持久化策略，默认 none */
        persistence?: 'local' | 'session' | 'none'
    }
    /** 自定义登录私钥（服务端签发 ticket 使用），字段名在组装时映射为官方 snake_case */
    credentials?: {
        privateKey: string
        privateKeyId: string
        envId: string
    }
    /** 函数型云托管上下文，用于免签名调用 */
    context?: Record<string, unknown>
}

/** 云函数上下文解析结果 */
export interface ParseContextResult {
    env?: string
    source?: string
    functionName?: string
    requestId?: string
    [key: string]: unknown
}

// ── 错误处理 ──

/** 错误分类：用于统一重试策略与上层错误映射 */
export type ErrorCategory =
    | 'auth'
    | 'database'
    | 'storage'
    | 'functions'
    | 'ai'
    | 'network'
    | 'validation'
    | 'permission'
    | 'system'
    | 'unknown'

/** 对外统一错误结构，生产环境不返回堆栈 */
export interface CloudBaseErrorResponse {
    code: string
    category: ErrorCategory
    message: string
    stack?: string
}

/** 统一操作结果（成功数据 / 失败信息二选一） */
export interface CloudBaseResult<T = unknown> {
    data: T | null
    error: CloudBaseErrorResponse | null
}

// ── 云函数 ──

/** callFunction 入参，对齐官方 CallFunctionOptions */
export interface CallFunctionOptions {
    name: string
    data?: Record<string, unknown>
    type?: 'event' | 'http'
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD'
    path?: string
    header?: Record<string, string>
    parse?: boolean
    callback?: (result: unknown) => void
    /** 是否允许网络错误重试；默认 false，写操作应避免重复调用 */
    retry?: boolean
}

/** callFunction 返回值（白名单字段） */
export interface CallFunctionResponse<T = unknown> {
    code?: string
    message?: string
    result?: T
    requestId?: string
}

/** 模板消息发送参数（仅服务端） */
export interface SendTemplateNotificationParams {
    notifyId: string
    data: Record<string, unknown>
    url?: string
}

/** 模板消息发送选项 */
export interface SendTemplateNotificationOptions {
    timeout?: number
}

/** 模板消息发送结果 */
export interface SendTemplateNotificationResult {
    result?: unknown
    requestId?: string
}

/** APIs 连接器通用请求选项 */
export interface CallApiOptions {
    method?: 'get' | 'post' | 'put' | 'delete' | 'head' | 'patch' | 'request'
    url?: string
    data?: unknown
    params?: Record<string, unknown>
    headers?: Record<string, string>
    timeout?: number
}

// ── TC3 签名（管理 API） ──

/** TC3-HMAC-SHA256 签名入参 */
export interface Tc3AuthOptions {
    secretId: string
    secretKey: string
    service: string
    region: string
    action: string
    version: string
    payload?: Record<string, unknown>
    timestamp?: string
}

/**
 * TC3 签名生成的请求头（键为官方 HTTP 头名：Authorization、X-TC-Action、
 * X-TC-Timestamp、X-TC-Version、Content-Type、X-TC-Region）。
 */
export type Tc3SignedHeaders = Record<string, string>

// ── NoSQL 数据库 ──

/** 排序方向 */
export type OrderByDirection = 'asc' | 'desc'

/** 查询条件：字段名到值或操作符表达式的映射 */
export type QueryCondition = Record<string, unknown>

/** 新增文档结果 */
export interface AddResult {
    id?: string
    ids?: string[]
}

/** 单条/列表查询结果 */
export interface GetResult<T = Record<string, unknown>> {
    data: T[]
}

/** 覆盖写入结果 */
export interface SetResult {
    updated?: number
    created?: number
}

/** 更新结果 */
export interface UpdateResult {
    updated: number
}

/** 删除结果 */
export interface RemoveResult {
    deleted: number
}

/** 计数结果 */
export interface CountResult {
    total: number
}

/** 事务执行选项 */
export interface TransactionOptions {
    /** 事务冲突最大重试次数，默认 3 */
    times?: number
}

// ── 认证 ──

/** 邮箱密码注册/登录凭据 */
export interface PasswordCredentials {
    email: string
    password: string
}

/** 手机验证码登录凭据 */
export interface OtpCredentials {
    phone: string
    code: string
}

/** OAuth 登录凭据 */
export interface OAuthCredentials {
    provider: string
    redirectTo?: string
}

/** 验证码发送结果 */
export interface VerifyCodeResult {
    messageId?: string
    verifyOtp?: (code: string) => Promise<unknown>
}

/** 认证状态变化事件 */
export interface AuthStateEvent {
    event: string
    user: unknown
    isLoggedIn: boolean
}

/** 用户资料更新参数 */
export interface UpdateUserParams {
    email?: string
    phone?: string
    password?: string
    data?: Record<string, unknown>
}

// ── 云存储 ──

/** 上传文件输入，FileBody 对齐官方：可为 Buffer、路径或流式对象 */
export type FileBody = Buffer | Uint8Array | string | { filePath: string }

/** 上传选项 */
export interface UploadOptions {
    /** 云端目标路径 */
    cloudPath: string
    /** 文件内容 */
    fileBody: FileBody
    /** 自定义响应字段白名单 */
    headers?: Record<string, string>
    /** 文件 MIME 类型；无法从 fileBody 推断且配置了白名单时必填 */
    mimeType?: string
    /** 文件大小（字节）；无法从 fileBody 推断时可显式提供 */
    size?: number
}

/** 上传结果 */
export interface UploadResult {
    fileID: string
    statusCode?: number
}

/** 临时访问链接结果 */
export interface TempUrlResult {
    fileList: Array<{ fileID: string; tempFileURL: string; status?: number }>
}

/** 签名链接结果 */
export interface SignedUrlResult {
    signedUrl: string
    expiresAt?: number
}

/** 签名上传链接结果（网关直连） */
export interface SignedUploadUrlResult {
    url: string
    token?: string
    authorization?: string
    cosFileId?: string
    downloadUrl?: string
}

/** 公网链接结果 */
export interface PublicUrlResult {
    publicUrl: string
}

/** 存储安全配置：上传路径与类型白名单 */
export interface StorageSecurityConfig {
    allowedMimeTypes?: string[]
    allowedExtensions?: string[]
    maxFileSize?: number
    maxSignedExpiry?: number
}

// ── 数据模型 ──

/** 模型过滤操作符 */
export type ModelFilterOperator =
    | '$eq'
    | '$ne'
    | '$gt'
    | '$gte'
    | '$lt'
    | '$lte'
    | '$in'
    | '$nin'
    | '$like'
    | '$is'
    | '$not'
    | '$or'
    | '$and'
    | '$match'

/** 模型查询过滤条件 */
export interface ModelFilter {
    where?: Record<string, unknown>
    select?: string[]
    orderBy?: Array<{ field: string; direction: OrderByDirection }>
    pageSize?: number
    pageNumber?: number
    getCount?: boolean
}

/** 模型列表返回 */
export interface ModelListResult<T = Record<string, unknown>> {
    data: T[]
    total?: number
    pageSize?: number
    pageNumber?: number
}

/** 模型变更结果 */
export interface ModelAffectedResult {
    affected: number
}

// ── MySQL 关系型数据库 ──

/** MySQL 查询结果 */
export interface MySQLResult<T = Record<string, unknown>> {
    data: T[]
    count?: number
}

/** MySQL 过滤操作符 */
export type MySQLFilterOperator =
    | 'eq'
    | 'neq'
    | 'gt'
    | 'gte'
    | 'lt'
    | 'lte'
    | 'like'
    | 'in'
    | 'is'
    | 'not'
    | 'or'
    | 'match'
    | 'filter'

// ── 实时数据推送 ──

/** 实时变更载荷 */
export interface RealtimeChange<T = Record<string, unknown>> {
    docs: T[]
    docChanges?: Array<{ type: string; doc: T; oldDoc?: T }>
}

/** 实时监听选项 */
export interface RealtimeWatchOptions<T = Record<string, unknown>> {
    onChange: (change: RealtimeChange<T>) => void
    onError?: (error: unknown) => void
}

/** 实时监听器契约 */
export interface RealtimeListener {
    close: () => void
}

// ── AI 大模型 ──

/** 对话消息 */
export interface ChatModelMessage {
    role: 'user' | 'assistant' | 'system' | 'tool'
    content: string
}

/** 函数工具定义 */
export interface FunctionTool {
    name: string
    description: string
    parameters: Record<string, unknown>
    fn: (args: Record<string, unknown>) => Promise<unknown>
}

/** 文本生成输入 */
export interface GenerateTextInput {
    model: string
    messages: ChatModelMessage[]
    temperature?: number
    topP?: number
    tools?: FunctionTool[]
    maxSteps?: number
}

/** Token 用量（内部统一驼峰命名，收窄时由官方 snake_case 映射） */
export interface TokenUsage {
    promptTokens: number
    completionTokens: number
    totalTokens: number
}

/** 文本生成结果 */
export interface GenerateTextResult {
    text: string
    messages: ChatModelMessage[]
    usage: TokenUsage
    rawResponses: unknown[]
}

/** 流式数据块 */
export interface DataChunk {
    choices: Array<{ delta: { content?: string; role?: string } }>
    usage: TokenUsage
    rawResponse: unknown
}

/** 流式生成结果 */
export interface StreamTextResult {
    textStream: ReadableStream<string>
    dataStream: ReadableStream<DataChunk>
    messages: Promise<ChatModelMessage[]>
    usage: Promise<TokenUsage>
}

/** 智能体会话消息发送结果 */
export interface BotMessageResult {
    messageId?: string
    content?: string
    [key: string]: unknown
}
