/**
 * PostgreSQL SDK 配置层：默认值合并、字段校验与连接池参数映射。
 * 复用约定：resolvePgConfig 为纯函数（仅读 NODE_ENV 判定生产模式），便于单测直接覆盖；
 * 池参数只在本文件映射，client 与 pool 不各自解释配置。
 * 关键约束：必须显式给出连接串或 host+user+database，不隐式读取 PG* 环境变量；
 * 连接串与密码仅用于建连与缓存键指纹，快照与日志一律脱敏。
 */
import { createHash, randomUUID } from 'node:crypto'
import { createConfigError } from './errors'
import type { PgConfig, PgSettingsSnapshot, ResolvedPgConfig } from './types'
import type { PoolConfig } from 'pg'
import { isProductionEnv } from '../../core/env'

/** 默认配置：连接池与超时的基线值，可由 PgConfig 逐项覆盖 */
export const PG_DEFAULT_CONFIG = {
    port: 5432,
    max: 10,
    min: 0,
    idleTimeoutMs: 30000,
    connectionTimeoutMs: 10000,
    statementTimeoutMs: 15000,
    queryTimeoutMs: 20000,
    applicationName: 'cloudbase-pg-sdk',
    allowExitOnIdle: true,
    keepAlive: true,
    transactionRetries: 0,
} as const

/** search_path 允许的字符：模式名与逗号，禁止引号与分号注入 */
const SEARCH_PATH_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]*([ \t]*,[ \t]*[A-Za-z_][A-Za-z0-9_$]*)*$/u

/** 校验正整数配置项 */
function assertPositiveInteger(value: number, field: string): void {
    if (!Number.isInteger(value) || value <= 0) {
        throw createConfigError(`${field} 必须为正整数，当前为 ${String(value)}`)
    }
}

/** 校验非负整数配置项 */
function assertNonNegativeInteger(value: number, field: string): void {
    if (!Number.isInteger(value) || value < 0) {
        throw createConfigError(`${field} 必须为非负整数，当前为 ${String(value)}`)
    }
}

/** 判断字符串是否非空（去除首尾空白后） */
function isNonEmpty(value: string | undefined): value is string {
    return typeof value === 'string' && value.trim().length > 0
}

/** 连接输入：二选一（DSN 或 host/user/database），DSN 优先 */
type ConnectionInput = Pick<ResolvedPgConfig, 'connectionString' | 'host' | 'user' | 'database'>

/** 连接池参数 */
interface PoolSettings {
    max: number
    min: number
}

/** 四类超时参数 */
interface TimeoutSettings {
    idleTimeoutMs: number
    connectionTimeoutMs: number
    statementTimeoutMs: number
    queryTimeoutMs: number
}

/** 校验连接输入并返回生效字段 */
function validateConnectionInput(config: PgConfig): ConnectionInput {
    const hasConnectionString = isNonEmpty(config.connectionString)
    const hasFields = isNonEmpty(config.host) && isNonEmpty(config.user) && isNonEmpty(config.database)
    if (!hasConnectionString && !hasFields) {
        throw createConfigError('必须提供 connectionString，或同时提供 host、user、database')
    }
    if (hasConnectionString) return { connectionString: config.connectionString }
    return {
        ...(isNonEmpty(config.host) ? { host: config.host } : {}),
        ...(isNonEmpty(config.user) ? { user: config.user } : {}),
        ...(isNonEmpty(config.database) ? { database: config.database } : {}),
    }
}

/** 校验端口与池参数 */
function validatePoolSettings(config: PgConfig): PoolSettings {
    const port = config.port ?? PG_DEFAULT_CONFIG.port
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw createConfigError(`port 必须在 1-65535 之间，当前为 ${String(port)}`)
    }
    const max = config.max ?? PG_DEFAULT_CONFIG.max
    const min = config.min ?? PG_DEFAULT_CONFIG.min
    assertPositiveInteger(max, 'max')
    assertNonNegativeInteger(min, 'min')
    if (min > max) {
        throw createConfigError(`min(${String(min)}) 不能大于 max(${String(max)})`)
    }
    return { max, min }
}

/** 校验四类超时参数 */
function validateTimeouts(config: PgConfig): TimeoutSettings {
    const idleTimeoutMs = config.idleTimeoutMs ?? PG_DEFAULT_CONFIG.idleTimeoutMs
    const connectionTimeoutMs = config.connectionTimeoutMs ?? PG_DEFAULT_CONFIG.connectionTimeoutMs
    const statementTimeoutMs = config.statementTimeoutMs ?? PG_DEFAULT_CONFIG.statementTimeoutMs
    const queryTimeoutMs = config.queryTimeoutMs ?? PG_DEFAULT_CONFIG.queryTimeoutMs
    assertNonNegativeInteger(idleTimeoutMs, 'idleTimeoutMs')
    assertPositiveInteger(connectionTimeoutMs, 'connectionTimeoutMs')
    assertPositiveInteger(statementTimeoutMs, 'statementTimeoutMs')
    assertPositiveInteger(queryTimeoutMs, 'queryTimeoutMs')
    return { idleTimeoutMs, connectionTimeoutMs, statementTimeoutMs, queryTimeoutMs }
}

/** 校验重试次数与 searchPath，返回重试次数与生效路径 */
function validateRetriesAndSearchPath(config: PgConfig): { transactionRetries: number; searchPath?: string } {
    const transactionRetries = config.transactionRetries ?? PG_DEFAULT_CONFIG.transactionRetries
    assertNonNegativeInteger(transactionRetries, 'transactionRetries')
    if (transactionRetries > 5) {
        throw createConfigError(`transactionRetries 不得超过 5，当前为 ${String(transactionRetries)}`)
    }
    const searchPath = config.searchPath?.trim()
    if (searchPath !== undefined && searchPath.length > 0 && !SEARCH_PATH_PATTERN.test(searchPath)) {
        throw createConfigError('searchPath 仅允许字母、数字、下划线、$ 与逗号分隔')
    }
    return {
        transactionRetries,
        ...(searchPath === undefined || searchPath.length === 0 ? {} : { searchPath }),
    }
}

/** 校验 TLS 配置：生产必须启用 TLS 且校验证书 */
function validateTls(config: PgConfig, isProduction: boolean): void {
    if (isProduction && config.ssl !== true && typeof config.ssl !== 'object') {
        throw createConfigError('生产环境必须启用 TLS：请设置 ssl:true 或提供 ssl 配置')
    }
    if (isProduction && typeof config.ssl === 'object' && config.ssl.rejectUnauthorized === false) {
        throw createConfigError('生产环境必须校验服务端证书，ssl.rejectUnauthorized 不能为 false')
    }
}

/**
 * 合并默认值并校验配置。
 * @param config 调用方配置
 * @returns 归一化配置（含默认值）
 * @throws PgSdkError 配置非法时抛出 PG_CONFIG_INVALID
 */
export function resolvePgConfig(config: PgConfig): ResolvedPgConfig {
    const connection = validateConnectionInput(config)
    const { max, min } = validatePoolSettings(config)
    const timeouts = validateTimeouts(config)
    const { transactionRetries, searchPath } = validateRetriesAndSearchPath(config)
    const isProduction = config.isProduction ?? isProductionEnv()
    validateTls(config, isProduction)

    return {
        ...connection,
        port: config.port ?? PG_DEFAULT_CONFIG.port,
        ...(config.password === undefined ? {} : { password: config.password }),
        ...(config.ssl === undefined ? {} : { ssl: config.ssl }),
        max,
        min,
        ...timeouts,
        applicationName: config.applicationName ?? PG_DEFAULT_CONFIG.applicationName,
        ...(searchPath === undefined ? {} : { searchPath }),
        allowExitOnIdle: config.allowExitOnIdle ?? PG_DEFAULT_CONFIG.allowExitOnIdle,
        keepAlive: config.keepAlive ?? PG_DEFAULT_CONFIG.keepAlive,
        transactionRetries,
        isProduction,
    }
}

/**
 * 映射为 pg 连接池参数。
 * @param config 归一化配置
 * @returns 可直接传给 new Pool() 的配置
 */
export function toPoolConfig(config: ResolvedPgConfig): PoolConfig {
    return {
        ...(config.connectionString === undefined ? {} : { connectionString: config.connectionString }),
        ...(config.host === undefined ? {} : { host: config.host }),
        port: config.port,
        ...(config.user === undefined ? {} : { user: config.user }),
        ...(config.password === undefined ? {} : { password: config.password }),
        ...(config.database === undefined ? {} : { database: config.database }),
        ...(config.ssl === undefined ? {} : { ssl: config.ssl }),
        max: config.max,
        min: config.min,
        idleTimeoutMillis: config.idleTimeoutMs,
        connectionTimeoutMillis: config.connectionTimeoutMs,
        statement_timeout: config.statementTimeoutMs,
        query_timeout: config.queryTimeoutMs,
        application_name: config.applicationName,
        allowExitOnIdle: config.allowExitOnIdle,
        keepAlive: config.keepAlive,
        ...(config.searchPath === undefined ? {} : { options: `-c search_path=${config.searchPath}` }),
    }
}

/**
 * 生成连接池缓存键：对连接要素取 SHA-256 指纹，同一进程内相同配置共享连接池。
 * @param config 归一化配置
 * @returns 不含凭证原文的缓存键
 */
export function buildPoolKey(config: ResolvedPgConfig): string {
    const sslFlag = config.ssl === undefined || config.ssl === false ? 'off' : 'on'
    // 密码与证书都影响连接身份，必须进入指纹；函数型密码无法预知取值，禁用跨实例共享
    const passwordFingerprint = typeof config.password === 'function'
        ? `fn-${randomUUID()}`
        : typeof config.password === 'string'
            ? createHash('sha256').update(config.password).digest('hex')
            : ''
    const sslMaterial = typeof config.ssl === 'object'
        ? [
            String(config.ssl.rejectUnauthorized ?? true),
            ...[config.ssl.ca, config.ssl.cert, config.ssl.key]
                .map((value) => typeof value === 'string' ? createHash('sha256').update(value).digest('hex') : ''),
        ].join('|')
        : ''
    const fingerprint = createHash('sha256')
        .update([
            config.connectionString ?? '',
            config.host ?? '',
            String(config.port),
            config.user ?? '',
            passwordFingerprint,
            config.database ?? '',
            sslFlag,
            sslMaterial,
            String(config.max),
            String(config.min),
            String(config.statementTimeoutMs),
            String(config.queryTimeoutMs),
            String(config.idleTimeoutMs),
            String(config.connectionTimeoutMs),
            String(config.keepAlive),
            String(config.allowExitOnIdle),
            config.searchPath ?? '',
            config.applicationName,
        ].join('\u0000'))
        .digest('hex')
    return `${config.host ?? 'dsn'}:${config.database ?? '-'}:${config.port}:${fingerprint}`
}

/**
 * 生成可对外展示的配置快照。
 * @param config 归一化配置
 * @returns 不含密码、证书与连接串原文的快照
 */
export function toSettingsSnapshot(config: ResolvedPgConfig): PgSettingsSnapshot {
    return {
        source: config.connectionString === undefined ? 'fields' : 'connectionString',
        ...(config.host === undefined ? {} : { host: config.host }),
        port: config.port,
        ...(config.database === undefined ? {} : { database: config.database }),
        ...(config.user === undefined ? {} : { user: config.user }),
        applicationName: config.applicationName,
        max: config.max,
        min: config.min,
        idleTimeoutMs: config.idleTimeoutMs,
        connectionTimeoutMs: config.connectionTimeoutMs,
        statementTimeoutMs: config.statementTimeoutMs,
        queryTimeoutMs: config.queryTimeoutMs,
        transactionRetries: config.transactionRetries,
        isSslEnabled: config.ssl !== undefined && config.ssl !== false,
    }
}
