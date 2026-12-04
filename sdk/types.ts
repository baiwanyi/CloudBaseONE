/**
 * CloudBase SDK 公共类型契约：薄封装自定义契约 + 官方 v3 类型转出。
 * 复用约定：官方已内建 Result / SafeResult / ICloudbaseError 与各能力 DTO，一律从官方包转出，
 * 只在官方缺失或口径不同处定义框架类型；保留模块通过本文件统一取型。
 * 关键约束：外部返回先落 unknown 再经守卫收窄；自定义错误分类不覆盖官方错误契约。
 */

// ── 官方类型转出：响应形状、错误契约与能力 DTO ──

export type {
    Result,
    SafeResult,
    ICloudbaseError,
    CloudbaseErrorBrand,
    CloudbaseErrorLike,
    ICloudbaseConfig,
    ICloudbase,
    CloudbaseClient,
    AuthCapability,
    DatabaseCapability,
    FunctionsCapability,
    StorageCapability,
    RealtimeCapability,
} from '@cloudbase/js-sdk/types'
export type {
    ICloudbaseUploadFileParams,
    ICloudbaseUploadFileResult,
    ICloudbaseDownloadFileParams,
    ICloudbaseDownloadFileResult,
    ICloudbaseDeleteFileParams,
    ICloudbaseDeleteFileResult,
    ICloudbaseGetTempFileURLParams,
    ICloudbaseGetTempFileURLResult,
} from '@cloudbase/js-sdk/types/storage'
export type { ICallFunctionOptions, ICallFunctionResponse } from '@cloudbase/js-sdk/types/functions'

// ── 框架初始化配置：官方配置的公开子集 + 自定义私有字段 ──

/** CloudBase 初始化配置：字段集保持框架公开契约，映射由 core/init-options 负责 */
export interface CloudBaseConfig {
    /** 环境 ID（必填） */
    env: string
    /** Publishable Key，前端免密访问使用 */
    accessKey?: string
    /** 腾讯云 SecretId，服务端使用 */
    secretId?: string
    /** 腾讯云 SecretKey，服务端使用 */
    secretKey?: string
    /** 临时凭证会话令牌：使用 STS 临时密钥时必须同时提供 */
    sessionToken?: string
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
        detectSessionInUrl?: boolean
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

// ── 统一错误分类与响应（框架自定义，不覆盖官方错误契约） ──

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

// ── 文档数据库DTO（DatabaseService 的公开契约） ──

/** 排序方向 */
export type OrderByDirection = 'asc' | 'desc'

/** 查询条件：字段名到值或操作符表达式的映射 */
export type QueryCondition = Record<string, unknown>

/** 查询比较操作符名（对应 db.command.eq/neq/lt/lte/gt/gte） */
export type QueryOperator = 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte'

/** 字段更新操作符名（对应 db.command.inc/mul/push/pull/remove/set） */
export type UpdateOperator = 'inc' | 'mul' | 'push' | 'pull' | 'remove' | 'set'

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

/** 聚合结果：官方 aggregate().end() 返回 { data, requestId } */
export interface AggregateResult<T = Record<string, unknown>> {
    data: T[]
}

/** 聚合阶段名：与服务端聚合阶段名称一一对应 */
export type AggregateStage =
    | 'match'
    | 'group'
    | 'sort'
    | 'project'
    | 'limit'
    | 'skip'
    | 'lookup'
    | 'unwind'
    | 'addFields'
    | 'replaceRoot'
    | 'count'
    | 'geoNear'

// ── 实时数据推送（DatabaseService 监听契约） ──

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

// ── 存储上传策略（validateUploadPolicy 的契约） ──

/** 浏览器 File/Blob 的结构化约束，避免 SDK 类型依赖 DOM */
export interface BlobLike {
    readonly size: number
    readonly type?: string
}

/** 上传内容：字节数组/文本/浏览器 Blob/本地路径对象（Buffer 为 Uint8Array 子类） */
export type FileBody = Uint8Array | string | BlobLike | { filePath: string }

/** 上传选项：cloudPath 与内容二选一，白名单由 validateUploadPolicy 校验 */
export interface UploadOptions {
    cloudPath: string
    filePath?: FileBody
    fileBody?: FileBody
    headers?: Record<string, string>
    mimeType?: string
    size?: number
    onUploadProgress?: (progress: { loaded: number; total: number }) => void
}

/** 存储安全配置：上传路径与类型白名单 */
export interface StorageSecurityConfig {
    allowedMimeTypes?: string[]
    allowedExtensions?: string[]
    maxFileSize?: number
    maxSignedExpiry?: number
}
