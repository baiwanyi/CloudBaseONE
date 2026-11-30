/**
 * CloudBase 官方错误码查询：按码、按分类与关键词检索，并提供可读错误消息。
 * 复用约定：内部数据表为只读源，所有查询返回副本，避免外部修改污染。
 * 关键约束：未知错误码回退为通用文案，不得因此中断调用方错误处理流程。
 */

/** 错误码条目 */
export interface ErrorCodeEntry {
    code: string
    category: string
    message: string
}

/** 官方常见错误码表（按九大类整理） */
const ERROR_ENTRIES: readonly ErrorCodeEntry[] = [
    { code: 'AUTH_INVALID_CREDENTIALS', category: '认证', message: '用户名或密码错误' },
    { code: 'ACCESS_TOKEN_EXPIRED', category: '认证', message: '访问令牌已过期，请重新登录' },
    { code: 'AUTH_USER_NOT_FOUND', category: '认证', message: '用户不存在' },
    { code: 'AUTH_EMAIL_ALREADY_EXISTS', category: '认证', message: '邮箱已被注册' },
    { code: 'DATABASE_PERMISSION_DENIED', category: '数据库', message: '数据库读写权限不足' },
    { code: 'DATABASE_QUERY_TIMEOUT', category: '数据库', message: '数据库查询超时' },
    { code: 'DATABASE_DOCUMENT_NOT_EXIST', category: '数据库', message: '文档不存在' },
    { code: 'STORAGE_FILE_NOT_FOUND', category: '存储', message: '文件不存在' },
    { code: 'STORAGE_UPLOAD_FAILED', category: '存储', message: '文件上传失败' },
    { code: 'STORAGE_PERMISSION_DENIED', category: '存储', message: '没有文件访问权限' },
    { code: 'FUNCTION_INVOKE_FAILED', category: '云函数', message: '云函数调用失败' },
    { code: 'FUNCTION_TIMEOUT', category: '云函数', message: '云函数执行超时' },
    { code: 'AI_GENERATE_ERROR', category: 'AI', message: '模型生成失败' },
    { code: 'AI_MODEL_NOT_FOUND', category: 'AI', message: '模型不存在' },
    { code: 'NETWORK_ERROR', category: '网络', message: '网络连接异常' },
    { code: 'SYSTEM_ERROR', category: '系统', message: '系统内部错误' },
    { code: 'INVALID_PARAMETER', category: '参数', message: '请求参数无效' },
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
