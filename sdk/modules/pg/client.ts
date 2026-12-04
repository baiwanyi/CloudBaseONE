/**
 * PostgreSQL SDK 客户端：参数化查询、事务、健康检查与连接池租约生命周期。
 * 复用约定：查询与事务共用同一套执行/归一逻辑，返回结构统一为 PgQueryResult；
 * 错误经 PgSdkError 归一，事务内业务异常原样透传，不改变调用方错误语义。
 * 关键约束：实例关闭后不可复用（create 新实例即可）；事务必须走 transaction() 以便连接归还；
 * 只有串行化冲突与死锁才自动重试，且仅作用于事务边界，自动提交的写语句永不重试。
 */
import { resolvePgConfig, toSettingsSnapshot } from './config'
import { PgSdkError, isRetryablePgError } from './errors'
import { firstRow, firstValue, toPgMutationResult, toPgQueryResult } from './mapper'
import { acquirePool, closeAllPools, readPoolStats, releasePool } from './pool'
import { toPgStatement } from './sql'
import type {
    PgConfig,
    PgHealthResult,
    PgMutationResult,
    PgPoolStats,
    PgQueryParams,
    PgQueryResult,
    PgRow,
    PgSettingsSnapshot,
    PgStatement,
    PgTransactionContext,
    PgTransactionOptions,
    ResolvedPgConfig,
} from './types'
import type { Pool, PoolClient, QueryResult } from 'pg'
import { isRecord } from '../../core/guards'

/** 事务重试的指数退避基数（毫秒） */
const RETRY_BASE_DELAY_MS = 50

/** 单次重试等待上限（毫秒）：避免指数退避把实例长时间挂起 */
const MAX_RETRY_DELAY_MS = 2000

/** 事务重试次数上限，与配置层校验保持一致 */
const MAX_TRANSACTION_RETRIES = 5

/** 允许的事务隔离级别：SQL 标准名称，小写形态 */
const ISOLATION_LEVELS = new Set(['read committed', 'repeatable read', 'serializable'])

/** 需要归一为 PgSdkError 的网络类系统错误码 */
const SYSTEM_ERROR_CODES = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EPIPE',
    'ETIMEDOUT',
])

/** 执行者最小能力集：Pool 与 PoolClient 都满足，避免联合重载调用 */
interface QueryExecutor {
    query<R extends PgRow = PgRow>(
        config: string | { text: string; values: unknown[]; name?: string },
        values?: unknown[],
    ): Promise<QueryResult<R>>
}

/** 判断是否为 pg 驱动错误（SQLSTATE 或网络系统错误码），用于避免误包装业务异常 */
function isDriverError(error: unknown): boolean {
    if (!isRecord(error)) return false
    const code = error['code']
    if (typeof code !== 'string') return false
    if (/^[0-9A-Z]{5}$/u.test(code)) return true
    return SYSTEM_ERROR_CODES.has(code)
}

/** 事务异常归一：驱动错误转 PgSdkError，业务异常原样返回 */
function normalizeTransactionError(error: unknown, isProduction: boolean): unknown {
    if (PgSdkError.is(error)) return error
    return isDriverError(error) ? PgSdkError.from(error, { isProduction }) : error
}

/** 校验隔离级别并返回标准小写形态，非法值在取得连接前即失败 */
function resolveIsolationLevel(options?: PgTransactionOptions): string | undefined {
    if (options?.isolationLevel === undefined) return undefined
    const raw = options.isolationLevel
    const level = typeof raw === 'string' ? raw.toLowerCase() : ''
    if (!ISOLATION_LEVELS.has(level)) {
        throw new PgSdkError('PG_CONFIG_INVALID', 'config', `不支持的事务隔离级别: ${String(raw)}`)
    }
    return level
}

/** 构造 BEGIN 语句：隔离级别已由 resolveIsolationLevel 校验 */
function buildBeginStatement(options?: PgTransactionOptions, isolationLevel?: string): string {
    const parts = ['BEGIN']
    if (isolationLevel !== undefined) parts.push(`ISOLATION LEVEL ${isolationLevel.toUpperCase()}`)
    if (options?.readOnly === true) parts.push('READ ONLY')
    if (options?.deferrable === true) parts.push('DEFERRABLE')
    return parts.join(' ')
}

/** 指数退避等待 */
async function delay(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
        setTimeout(resolve, ms)
    })
}

/** 执行单条语句并归一错误，同时记录客户端耗时 */
async function executeStatement<T extends PgRow>(
    executor: QueryExecutor,
    statement: PgStatement,
    isProduction: boolean,
): Promise<{ result: QueryResult<T>; durationMs: number }> {
    const startedAt = Date.now()
    const config = statement.name === undefined
        ? { text: statement.text, values: [...statement.values] }
        : { text: statement.text, values: [...statement.values], name: statement.name }
    try {
        const result = await executor.query<T>(config)
        return { result, durationMs: Date.now() - startedAt }
    } catch (error) {
        throw PgSdkError.from(error, { isProduction })
    }
}

/** 查询端点基类：PgSdk 与事务上下文共享 query/queryOne/queryValue/execute 语义 */
abstract class SqlEndpoint implements PgTransactionContext {
    protected readonly isProduction: boolean

    protected constructor(isProduction: boolean) {
        this.isProduction = isProduction
    }

    /** 当前端点的执行者：连接池（非事务）或独占连接（事务内） */
    protected abstract executor(): QueryExecutor

    async query<T extends PgRow = PgRow>(input: string | PgStatement, params?: PgQueryParams): Promise<PgQueryResult<T>> {
        const statement = toPgStatement(input, params)
        const { result, durationMs } = await executeStatement<T>(this.executor(), statement, this.isProduction)
        return toPgQueryResult(result, durationMs)
    }

    async queryOne<T extends PgRow = PgRow>(input: string | PgStatement, params?: PgQueryParams): Promise<T | null> {
        const result = await this.query<T>(input, params)
        return firstRow(result.rows)
    }

    async queryValue<V = unknown>(input: string | PgStatement, params?: PgQueryParams): Promise<V | null> {
        const result = await this.query(input, params)
        return firstValue<V>(result)
    }

    async execute(input: string | PgStatement, params?: PgQueryParams): Promise<PgMutationResult> {
        const statement = toPgStatement(input, params)
        const { result, durationMs } = await executeStatement<PgRow>(this.executor(), statement, this.isProduction)
        return toPgMutationResult(result, durationMs)
    }
}

/** 事务上下文实现：绑定独占连接，禁止在事务外复用 */
class PgTransaction extends SqlEndpoint {
    private readonly client: PoolClient

    constructor(client: PoolClient, isProduction: boolean) {
        super(isProduction)
        this.client = client
    }

    protected override executor(): QueryExecutor {
        return this.client
    }
}

/**
 * PostgreSQL 客户端：一个实例持有一份连接池租约。
 * 【安全设计说明】密码与连接串仅用于建连；settings 返回脱敏快照；错误消息在生产模式通用化。
 */
export class PgSdk extends SqlEndpoint {
    private readonly pool: Pool
    private readonly poolKey: string
    private readonly config: ResolvedPgConfig
    private isClosed = false
    private closing: Promise<void> | null = null

    private constructor(config: ResolvedPgConfig, pool: Pool, poolKey: string) {
        super(config.isProduction)
        this.config = config
        this.pool = pool
        this.poolKey = poolKey
    }

    /**
     * 创建客户端：同配置在进程内共享连接池，用完必须调用 close() 释放租约。
     * @param config 连接配置
     * @returns PgSdk 实例
     * @throws PgSdkError 配置非法时抛出 PG_CONFIG_INVALID
     */
    static create(config: PgConfig): PgSdk {
        const resolved = resolvePgConfig(config)
        const { pool, key } = acquirePool(resolved)
        return new PgSdk(resolved, pool, key)
    }

    /** 关闭全部连接池：用于进程退出或集成测试清理 */
    static async shutdownAll(): Promise<void> {
        await closeAllPools()
    }

    /** 脱敏配置快照 */
    get settings(): PgSettingsSnapshot {
        return toSettingsSnapshot(this.config)
    }

    /** 当前连接池状态（共享池的连接数含其它实例的租约） */
    get poolStats(): PgPoolStats {
        return readPoolStats(this.poolKey)
    }

    protected override executor(): QueryExecutor {
        this.assertOpen()
        return this.pool
    }

    /**
     * 执行事务：独占一条连接，成功提交、异常回滚，连接在 finally 中归还。
     * @param handler 事务体，必须使用传入的上下文执行语句
     * @param options 隔离级别、只读与重试次数
     * @returns 事务体的返回值
     * @throws PgSdkError 数据库错误；事务体内抛出的业务异常原样透传
     */
    async transaction<T>(
        handler: (tx: PgTransactionContext) => Promise<T>,
        options?: PgTransactionOptions,
    ): Promise<T> {
        this.assertOpen()
        const isolationLevel = resolveIsolationLevel(options)
        if (options?.deferrable === true && (options.readOnly !== true || isolationLevel !== 'serializable')) {
            throw new PgSdkError(
                'PG_CONFIG_INVALID', 'config', 'DEFERRABLE 仅支持 SERIALIZABLE + READ ONLY 组合',
            )
        }
        // 调用方覆盖值同样受校验与上限约束：NaN 会让 attempt >= retries 恒假并无限重试
        const requestedRetries = options?.retries ?? this.config.transactionRetries
        if (!Number.isInteger(requestedRetries) || requestedRetries < 0) {
            throw new PgSdkError(
                'PG_CONFIG_INVALID', 'config',
                `事务重试次数必须为非负整数，当前为 ${String(requestedRetries)}`,
            )
        }
        if (requestedRetries > MAX_TRANSACTION_RETRIES) {
            throw new PgSdkError(
                'PG_CONFIG_INVALID', 'config',
                `事务重试次数不得超过 ${String(MAX_TRANSACTION_RETRIES)}`,
            )
        }
        const retries = requestedRetries
        for (let attempt = 0; ; attempt += 1) {
            try {
                return await this.runTransaction(handler, options, isolationLevel)
            } catch (error) {
                if (attempt >= retries || !isRetryablePgError(error)) throw error
                await delay(Math.min(RETRY_BASE_DELAY_MS * 2 ** attempt, MAX_RETRY_DELAY_MS))
            }
        }
    }

    /**
     * 健康检查：连通性与服务端版本，失败不抛错。
     * @returns 是否可用、耗时与版本信息
     */
    async healthCheck(): Promise<PgHealthResult> {
        const startedAt = Date.now()
        try {
            const result = await this.query<{ version: string }>('SELECT current_setting($1) AS version', ['server_version'])
            const version = result.rows[0]?.version
            return {
                ok: true,
                latencyMs: Date.now() - startedAt,
                ...(version === undefined ? {} : { serverVersion: version }),
            }
        } catch (error) {
            return {
                ok: false,
                latencyMs: Date.now() - startedAt,
                error: PgSdkError.from(error, { isProduction: this.config.isProduction }).toJSON(),
            }
        }
    }

    /**
     * 释放连接池租约：引用计数归零时关闭池，实例随即不可复用。
     */
    async close(): Promise<void> {
        if (this.closing !== null) return this.closing
        this.isClosed = true
        this.closing = releasePool(this.poolKey)
        return this.closing
    }

    /** 事务实现：BEGIN → handler → COMMIT，异常回滚并归还连接 */
    private async runTransaction<T>(
        handler: (tx: PgTransactionContext) => Promise<T>,
        options: PgTransactionOptions | undefined,
        isolationLevel: string | undefined,
    ): Promise<T> {
        const client = await this.connect()
        let isFinished = false
        try {
            await executeStatement<PgRow>(
                client,
                { text: buildBeginStatement(options, isolationLevel), values: [] },
                this.config.isProduction,
            )
            const result = await handler(new PgTransaction(client, this.config.isProduction))
            await executeStatement<PgRow>(client, { text: 'COMMIT', values: [] }, this.config.isProduction)
            isFinished = true
            return result
        } catch (error) {
            if (!isFinished) {
                try {
                    await executeStatement<PgRow>(client, { text: 'ROLLBACK', values: [] }, this.config.isProduction)
                } catch {
                    // 回滚失败时由连接释放兜底：pg 依据连接状态决定回收或断开，不覆盖原始错误
                }
            }
            throw normalizeTransactionError(error, this.config.isProduction)
        } finally {
            client.release()
        }
    }

    /** 从池中获取连接，超时与拒绝统一归一 */
    private async connect(): Promise<PoolClient> {
        this.assertOpen()
        let client: PoolClient
        try {
            client = await this.pool.connect()
        } catch (error) {
            throw PgSdkError.from(error, { isProduction: this.config.isProduction })
        }
        if (this.isClosed) {
            client.release()
            throw new PgSdkError('PG_CLIENT_CLOSED', 'config', 'PgSdk 已关闭，请重新 create() 获取新实例')
        }
        return client
    }

    /** 关闭后拒绝一切查询，避免复用已 end 的连接池 */
    private assertOpen(): void {
        if (this.isClosed) {
            throw new PgSdkError('PG_CLIENT_CLOSED', 'config', 'PgSdk 已关闭，请重新 create() 获取新实例')
        }
    }
}

/**
 * 一次性使用封装：自动创建并在结束时释放租约，适合脚本与短生命周期任务。
 * @param config 连接配置
 * @param handler 使用客户端的回调
 * @returns 回调返回值
 */
export async function withPg<T>(config: PgConfig, handler: (sdk: PgSdk) => Promise<T>): Promise<T> {
    const sdk = PgSdk.create(config)
    try {
        return await handler(sdk)
    } finally {
        await sdk.close()
    }
}
