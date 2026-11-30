/**
 * CloudBase 官方错误码查询：按码、分类与关键词检索，并提供可读错误消息与重试判定。
 * 复用约定：内部数据表为只读源，所有查询返回副本，避免外部修改污染；
 * 错误码与 categories 对齐官方文档（认证/数据库/存储/云函数/AI/网络/系统/参数/权限）。
 * 关键约束：未知错误码回退为通用文案，不得因此中断调用方错误处理流程；
 * 重试判定只描述错误性质，写操作是否重试仍由调用方决定。
 */
import type { ErrorCategory } from '../types'

/** 错误码条目 */
export interface ErrorCodeEntry {
    code: string
    category: ErrorCategory
    message: string
}

/** 官方常见错误码表（按九大类整理） */
const ERROR_ENTRIES: readonly ErrorCodeEntry[] = [
    { code: 'AUTH_INVALID_CREDENTIALS', category: 'auth', message: '用户名或密码错误' },
    { code: 'ACCESS_TOKEN_EXPIRED', category: 'auth', message: '访问令牌已过期，请重新登录' },
    { code: 'AUTH_USER_NOT_FOUND', category: 'auth', message: '用户不存在' },
    { code: 'AUTH_EMAIL_ALREADY_EXISTS', category: 'auth', message: '邮箱已被注册' },
    { code: 'AUTH_PHONE_ALREADY_EXISTS', category: 'auth', message: '手机号已被注册' },
    { code: 'AUTH_INVALID_OTP', category: 'auth', message: '验证码无效或已过期' },
    { code: 'AUTH_SESSION_EXPIRED', category: 'auth', message: '会话已过期，请重新登录' },
    { code: 'AUTH_PROVIDER_DISABLED', category: 'auth', message: '该登录方式未启用，请先在控制台开启' },
    { code: 'AUTH_PERMISSION_DENIED', category: 'auth', message: '当前身份无权执行该认证操作' },
    { code: 'DATABASE_PERMISSION_DENIED', category: 'database', message: '数据库读写权限不足' },
    { code: 'DATABASE_QUERY_TIMEOUT', category: 'database', message: '数据库查询超时' },
    { code: 'DATABASE_DOCUMENT_NOT_EXIST', category: 'database', message: '文档不存在' },
    { code: 'DATABASE_DUPLICATE_KEY', category: 'database', message: '主键冲突，记录已存在' },
    { code: 'DATABASE_INVALID_PARAM', category: 'database', message: '数据库请求参数无效' },
    { code: 'DATABASE_TRANSACTION_CONFLICT', category: 'database', message: '事务冲突，请重试' },
    { code: 'STORAGE_FILE_NOT_FOUND', category: 'storage', message: '文件不存在' },
    { code: 'STORAGE_UPLOAD_FAILED', category: 'storage', message: '文件上传失败' },
    { code: 'STORAGE_PERMISSION_DENIED', category: 'storage', message: '没有文件访问权限' },
    { code: 'STORAGE_NOT_EXIST', category: 'storage', message: '存储资源不存在，请先创建存储桶' },
    { code: 'STORAGE_BUCKET_NOT_FOUND', category: 'storage', message: '存储桶不存在，请先创建目标桶' },
    { code: 'STORAGE_CONTENT_LENGTH_REQUIRED', category: 'storage', message: '上传请求缺少文件长度' },
    { code: 'STORAGE_INVALID_PATH', category: 'storage', message: '文件路径非法' },
    { code: 'FUNCTION_INVOKE_FAILED', category: 'functions', message: '云函数调用失败' },
    { code: 'FUNCTION_TIMEOUT', category: 'functions', message: '云函数执行超时' },
    { code: 'FUNCTION_NOT_FOUND', category: 'functions', message: '云函数不存在或未部署' },
    { code: 'FUNCTION_PAYLOAD_TOO_LARGE', category: 'functions', message: '云函数入参超过大小上限' },
    { code: 'AI_GENERATE_ERROR', category: 'ai', message: '模型生成失败' },
    { code: 'AI_MODEL_NOT_FOUND', category: 'ai', message: '模型不存在' },
    { code: 'AI_MODEL_NOT_ENABLED', category: 'ai', message: '模型未启用，请先在控制台启用该模型' },
    { code: 'AI_QUOTA_EXCEEDED', category: 'ai', message: 'AI 调用额度不足' },
    { code: 'AI_STREAM_ERROR', category: 'ai', message: '流式响应中断' },
    { code: 'NETWORK_ERROR', category: 'network', message: '网络连接异常' },
    { code: 'RATE_LIMITED', category: 'network', message: '请求过于频繁，请稍后重试' },
    { code: 'SYSTEM_ERROR', category: 'system', message: '系统内部错误' },
    { code: 'SERVICE_UNAVAILABLE', category: 'system', message: '服务暂时不可用' },
    { code: 'INVALID_PARAMETER', category: 'validation', message: '请求参数无效' },
    { code: 'RESOURCE_NOT_FOUND', category: 'validation', message: '请求的资源不存在' },
    { code: 'PERMISSION_DENIED', category: 'permission', message: '没有操作权限' },
]

/** 错误码索引（码 -> 条目） */
const BY_CODE = new Map<string, ErrorCodeEntry>(ERROR_ENTRIES.map((entry) => [entry.code, entry]))

/** 按错误码查询（返回副本） */
export function getErrorCode(code: string): ErrorCodeEntry | null {
    const entry = BY_CODE.get(code)
    return entry ? { ...entry } : null
}

/** 按分类查询所有错误码（返回副本数组） */
export function getErrorsByCategory(category: string): ErrorCodeEntry[] {
    return ERROR_ENTRIES.filter((entry) => entry.category === category).map((entry) => ({ ...entry }))
}

/** 按关键词搜索错误码与消息（忽略大小写） */
export function searchErrorCodes(keyword: string): ErrorCodeEntry[] {
    const lower = keyword.toLowerCase()
    return ERROR_ENTRIES.filter((entry) =>
        entry.code.toLowerCase().includes(lower)
        || entry.message.toLowerCase().includes(lower),
    ).map((entry) => ({ ...entry }))
}

/** 获取可读错误消息：未知码回退为通用文案 */
export function getErrorMessage(code: string): string {
    return getErrorCode(code)?.message ?? `未知错误（${code}）`
}

/** 列出所有错误码分类 */
export function listErrorCategories(): string[] {
    return [...new Set(ERROR_ENTRIES.map((entry) => entry.category))]
}

/** 查询错误码所属分类：未知码回退为 unknown */
export function getErrorCategory(code: string): ErrorCategory {
    return getErrorCode(code)?.category ?? 'unknown'
}

/**
 * 判断错误码是否属于「可重试性质」。
 * 说明：仅表示网络、系统与超时类错误值得重试；写操作（上传、写入、删除）是否重试由调用方决定。
 */
export function isRetryableErrorCode(code: string): boolean {
    const category = getErrorCategory(code)
    return category === 'network' || category === 'system' || code === 'DATABASE_QUERY_TIMEOUT'
}
