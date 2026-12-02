/**
 * PostgreSQL SDK 错误体系：SQLSTATE 与系统错误统一归一为 PgSdkError。
 * 复用约定：底层 pg 抛出的原始错误一律经 PgSdkError.from 转换，调用方只处理稳定错误码；
 * 分类与可重试判定集中在本文件，事务重试与上层 HTTP 映射均以此为准。
 * 关键约束：生产模式只返回通用文案（不回显 SQL、列名与键值），堆栈仅非生产环境附加。
 */
import type { PgErrorCategory, PgErrorCode, PgErrorJSON } from './types'
import { isRecord } from '../../core/guards'

/** SDK 错误码常量：与 PgErrorCode 联合类型逐项对齐 */
export const PG_ERROR_CODES = {
    CONFIG_INVALID: 'PG_CONFIG_INVALID',
    CLIENT_CLOSED: 'PG_CLIENT_CLOSED',
    CONNECTION_FAILED: 'PG_CONNECTION_FAILED',
    CONNECTION_LOST: 'PG_CONNECTION_LOST',
    AUTH_FAILED: 'PG_AUTH_FAILED',
    DATABASE_NOT_FOUND: 'PG_DATABASE_NOT_FOUND',
    TOO_MANY_CONNECTIONS: 'PG_TOO_MANY_CONNECTIONS',
    POOL_EXHAUSTED: 'PG_POOL_EXHAUSTED',
    QUERY_TIMEOUT: 'PG_QUERY_TIMEOUT',
    LOCK_NOT_AVAILABLE: 'PG_LOCK_NOT_AVAILABLE',
    UNIQUE_VIOLATION: 'PG_UNIQUE_VIOLATION',
    FOREIGN_KEY_VIOLATION: 'PG_FOREIGN_KEY_VIOLATION',
    NOT_NULL_VIOLATION: 'PG_NOT_NULL_VIOLATION',
    CHECK_VIOLATION: 'PG_CHECK_VIOLATION',
    EXCLUSION_VIOLATION: 'PG_EXCLUSION_VIOLATION',
    VALUE_TOO_LONG: 'PG_VALUE_TOO_LONG',
    SYNTAX_ERROR: 'PG_SYNTAX_ERROR',
    UNDEFINED_TABLE: 'PG_UNDEFINED_TABLE',
    UNDEFINED_COLUMN: 'PG_UNDEFINED_COLUMN',
    UNDEFINED_FUNCTION: 'PG_UNDEFINED_FUNCTION',
    DATATYPE_MISMATCH: 'PG_DATATYPE_MISMATCH',
    PERMISSION_DENIED: 'PG_PERMISSION_DENIED',
    SERIALIZATION_FAILURE: 'PG_SERIALIZATION_FAILURE',
    DEADLOCK_DETECTED: 'PG_DEADLOCK_DETECTED',
    TRANSACTION_ABORTED: 'PG_TRANSACTION_ABORTED',
    UNKNOWN: 'PG_UNKNOWN',
} as const satisfies Record<string, PgErrorCode>

/** 错误码到分类的固定映射 */
const PG_ERROR_CATEGORY: Readonly<Record<PgErrorCode, PgErrorCategory>> = {
    PG_CONFIG_INVALID: 'config',
    PG_CLIENT_CLOSED: 'config',
    PG_CONNECTION_FAILED: 'connection',
    PG_CONNECTION_LOST: 'connection',
    PG_AUTH_FAILED: 'permission',
    PG_DATABASE_NOT_FOUND: 'config',
    PG_TOO_MANY_CONNECTIONS: 'connection',
    PG_POOL_EXHAUSTED: 'timeout',
    PG_QUERY_TIMEOUT: 'timeout',
    PG_LOCK_NOT_AVAILABLE: 'timeout',
    PG_UNIQUE_VIOLATION: 'constraint',
    PG_FOREIGN_KEY_VIOLATION: 'constraint',
    PG_NOT_NULL_VIOLATION: 'constraint',
    PG_CHECK_VIOLATION: 'constraint',
    PG_EXCLUSION_VIOLATION: 'constraint',
    PG_VALUE_TOO_LONG: 'constraint',
    PG_SYNTAX_ERROR: 'syntax',
    PG_UNDEFINED_TABLE: 'syntax',
    PG_UNDEFINED_COLUMN: 'syntax',
    PG_UNDEFINED_FUNCTION: 'syntax',
    PG_DATATYPE_MISMATCH: 'syntax',
    PG_PERMISSION_DENIED: 'permission',
    PG_SERIALIZATION_FAILURE: 'transaction',
    PG_DEADLOCK_DETECTED: 'transaction',
    PG_TRANSACTION_ABORTED: 'transaction',
    PG_UNKNOWN: 'unknown',
}

/** 通用文案：生产环境对外只暴露这一层，避免泄露库表结构与键值 */
const PG_ERROR_MESSAGES: Readonly<Record<PgErrorCode, string>> = {
    PG_CONFIG_INVALID: '数据库连接配置无效',
    PG_CLIENT_CLOSED: '数据库客户端已关闭',
    PG_CONNECTION_FAILED: '数据库连接失败',
    PG_CONNECTION_LOST: '数据库连接已断开',
    PG_AUTH_FAILED: '数据库认证失败',
    PG_DATABASE_NOT_FOUND: '目标数据库不存在',
    PG_TOO_MANY_CONNECTIONS: '数据库连接数已达上限',
    PG_POOL_EXHAUSTED: '数据库连接池已耗尽',
    PG_QUERY_TIMEOUT: '数据库查询超时',
    PG_LOCK_NOT_AVAILABLE: '数据库锁等待超时',
    PG_UNIQUE_VIOLATION: '违反唯一约束',
    PG_FOREIGN_KEY_VIOLATION: '违反外键约束',
    PG_NOT_NULL_VIOLATION: '违反非空约束',
    PG_CHECK_VIOLATION: '违反检查约束',
    PG_EXCLUSION_VIOLATION: '违反排他约束',
    PG_VALUE_TOO_LONG: '字段值超出长度限制',
    PG_SYNTAX_ERROR: 'SQL 语法错误',
    PG_UNDEFINED_TABLE: '目标表不存在',
    PG_UNDEFINED_COLUMN: '目标列不存在',
    PG_UNDEFINED_FUNCTION: '目标函数不存在',
    PG_DATATYPE_MISMATCH: '数据类型不匹配',
    PG_PERMISSION_DENIED: '数据库权限不足',
    PG_SERIALIZATION_FAILURE: '事务串行化冲突',
    PG_DEADLOCK_DETECTED: '检测到死锁',
    PG_TRANSACTION_ABORTED: '事务已中止，需回滚后重试',
    PG_UNKNOWN: '数据库操作失败',
}

/** SQLSTATE 到错误码映射（仅收录可判定的常见类别） */
const SQLSTATE_ERRORS: Readonly<Record<string, PgErrorCode>> = {
    '08001': 'PG_CONNECTION_FAILED',
    '08003': 'PG_CONNECTION_LOST',
    '08006': 'PG_CONNECTION_LOST',
    '23502': 'PG_NOT_NULL_VIOLATION',
    '23503': 'PG_FOREIGN_KEY_VIOLATION',
    '23505': 'PG_UNIQUE_VIOLATION',
    '23514': 'PG_CHECK_VIOLATION',
    '23P01': 'PG_EXCLUSION_VIOLATION',
    '25P02': 'PG_TRANSACTION_ABORTED',
    '22001': 'PG_VALUE_TOO_LONG',
    '28P01': 'PG_AUTH_FAILED',
    '3D000': 'PG_DATABASE_NOT_FOUND',
    '40001': 'PG_SERIALIZATION_FAILURE',
    '40P01': 'PG_DEADLOCK_DETECTED',
    '42501': 'PG_PERMISSION_DENIED',
    '42601': 'PG_SYNTAX_ERROR',
    '42703': 'PG_UNDEFINED_COLUMN',
    '42804': 'PG_DATATYPE_MISMATCH',
    '42883': 'PG_UNDEFINED_FUNCTION',
    '42P01': 'PG_UNDEFINED_TABLE',
    '53300': 'PG_TOO_MANY_CONNECTIONS',
    '55P03': 'PG_LOCK_NOT_AVAILABLE',
    '57014': 'PG_QUERY_TIMEOUT',
}

/** Node 系统错误码到 SDK 错误码映射 */
const SYSTEM_ERRORS: Readonly<Record<string, PgErrorCode>> = {
    ECONNREFUSED: 'PG_CONNECTION_FAILED',
    ECONNRESET: 'PG_CONNECTION_LOST',
    EHOSTUNREACH: 'PG_CONNECTION_FAILED',
    ENETUNREACH: 'PG_CONNECTION_FAILED',
    ENOTFOUND: 'PG_CONNECTION_FAILED',
    EAI_AGAIN: 'PG_CONNECTION_FAILED',
    EPIPE: 'PG_CONNECTION_LOST',
    ETIMEDOUT: 'PG_QUERY_TIMEOUT',
}

/** 从原始错误中提取的字段集合 */
interface PgErrorInfo {
    code?: string
    message?: string
    sqlState?: string
    table?: string
    constraint?: string
}

/** 判断字符串是否为五字符 SQLSTATE（数字与大写字母组成） */
function isSqlState(value: string): boolean {
    return /^[0-9A-Z]{5}$/u.test(value)
}

/** 从任意错误对象中安全提取 SQLSTATE、表名与约束名 */
function readPgErrorInfo(error: unknown): PgErrorInfo {
    if (!isRecord(error)) {
        return isMessageOnly(error)
    }
    const rawCode = error['code']
    const code = typeof rawCode === 'string' ? rawCode : undefined
    const rawSqlState = error['sqlState'] ?? error['sqlstate']
    const sqlState = typeof rawSqlState === 'string'
        ? rawSqlState
        : code !== undefined && isSqlState(code) ? code : undefined
    return {
        code,
        message: typeof error['message'] === 'string' ? error['message'] : undefined,
        sqlState,
        table: typeof error['table'] === 'string' ? error['table'] : undefined,
        constraint: typeof error['constraint'] === 'string' ? error['constraint'] : undefined,
    }
}

/** 非对象错误只保留消息文本 */
function isMessageOnly(error: unknown): PgErrorInfo {
    return error instanceof Error ? { message: error.message } : {}
}

/** 按 SQLSTATE、系统错误码与消息特征依次判定错误码 */
function resolveErrorCode(info: PgErrorInfo): PgErrorCode {
    const { sqlState, code, message } = info
    if (sqlState !== undefined) {
        const mapped = SQLSTATE_ERRORS[sqlState]
        if (mapped !== undefined) return mapped
    }
    if (code !== undefined && !isSqlState(code)) {
        const mapped = SYSTEM_ERRORS[code]
        if (mapped !== undefined) return mapped
    }
    const text = (message ?? '').toLowerCase()
    if (text.includes('timeout exceeded when trying to connect')) return 'PG_POOL_EXHAUSTED'
    if (text.includes('too many clients')) return 'PG_TOO_MANY_CONNECTIONS'
    if (text.includes('password authentication failed')) return 'PG_AUTH_FAILED'
    if (text.includes('database') && text.includes('does not exist')) return 'PG_DATABASE_NOT_FOUND'
    if (text.includes('connection terminated') || text.includes('client has encountered a connection error')) {
        return 'PG_CONNECTION_LOST'
    }
    if (text.includes('econnrefused') || text.includes('connect econnrefused')) return 'PG_CONNECTION_FAILED'
    if (text.includes('timeout')) return 'PG_QUERY_TIMEOUT'
    return 'PG_UNKNOWN'
}

/** 统一 PostgreSQL 错误：携带稳定错误码、分类与可定位的约束信息 */
export class PgSdkError extends Error {
    readonly code: PgErrorCode
    readonly category: PgErrorCategory
    readonly sqlState?: string
    readonly table?: string
    readonly constraint?: string
    private readonly isProduction: boolean

    constructor(
        code: PgErrorCode,
        category: PgErrorCategory,
        message: string,
        options?: {
            sqlState?: string
            table?: string
            constraint?: string
            isProduction?: boolean
            cause?: unknown
        },
    ) {
        super(message, options?.cause === undefined ? undefined : { cause: options.cause })
        this.name = 'PgSdkError'
        this.code = code
        this.category = category
        this.isProduction = options?.isProduction ?? process.env.NODE_ENV === 'production'
        if (options?.sqlState !== undefined) this.sqlState = options.sqlState
        if (options?.table !== undefined) this.table = options.table
        if (options?.constraint !== undefined) this.constraint = options.constraint
    }

    /** 序列化为对外错误结构：生产环境剔除堆栈 */
    toJSON(): PgErrorJSON {
        return {
            code: this.code,
            category: this.category,
            message: this.message,
            ...(this.sqlState === undefined ? {} : { sqlState: this.sqlState }),
            ...(this.isProduction || this.table === undefined ? {} : { table: this.table }),
            ...(this.isProduction || this.constraint === undefined ? {} : { constraint: this.constraint }),
            ...(this.isProduction || this.stack === undefined ? {} : { stack: this.stack }),
        }
    }

    /**
     * 把任意底层错误归一为 PgSdkError。
     * @param error 原始错误（pg 的 DatabaseError、Node 系统错误或业务异常）
     * @param options.isProduction 覆盖生产判定，默认取 NODE_ENV
     * @returns 归一后的 SDK 错误；已是 PgSdkError 时原样返回
     */
    static from(error: unknown, options?: { isProduction?: boolean }): PgSdkError {
        if (PgSdkError.is(error)) return error
        const isProduction = options?.isProduction ?? process.env.NODE_ENV === 'production'
        const info = readPgErrorInfo(error)
        const code = resolveErrorCode(info)
        const fallback = PG_ERROR_MESSAGES[code]
        const message = isProduction ? fallback : info.message ?? fallback
        return new PgSdkError(code, PG_ERROR_CATEGORY[code], message, {
            sqlState: info.sqlState,
            table: info.table,
            constraint: info.constraint,
            isProduction,
            cause: error,
        })
    }

    /** 类型守卫 */
    static is(error: unknown): error is PgSdkError {
        return error instanceof PgSdkError
    }
}

/** 判断错误是否可事务级重试：仅串行化冲突与死锁（事务已回滚，重试不会产生重复写入） */
export function isRetryablePgError(error: unknown): boolean {
    if (!PgSdkError.is(error)) return false
    return error.code === 'PG_SERIALIZATION_FAILURE' || error.code === 'PG_DEADLOCK_DETECTED'
}

/** 判断是否为唯一约束冲突：幂等写入与「已存在」分支的标准判据 */
export function isUniqueViolation(error: unknown): boolean {
    return PgSdkError.is(error) && error.code === 'PG_UNIQUE_VIOLATION'
}

/** 查询错误码对应的通用文案，未知码回退为兜底文案 */
export function getPgErrorMessage(code: PgErrorCode): string {
    return PG_ERROR_MESSAGES[code]
}

/** 构造配置类错误：配置校验阶段统一走此处，避免抛出裸 Error */
export function createConfigError(message: string): PgSdkError {
    return new PgSdkError('PG_CONFIG_INVALID', 'config', message)
}
