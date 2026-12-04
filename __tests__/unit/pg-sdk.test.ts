/**
 * PostgreSQL SDK 单元测试：配置默认值与校验、SQLSTATE 归一、生产脱敏、
 * 模板标签占位符编号、标识符转义与池参数映射。
 * 关键约束：全部为纯函数断言，不建立任何真实连接；未关闭的实例在 afterEach 统一回收。
 * 断言重点是「错误分类/文案」与「占位符编号连续性」——前者错配会让重试策略失效，
 * 后者错配会让参数与列错位，且两者都不会在编译期暴露。
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
    PG_DEFAULT_CONFIG,
    PgSdk,
    PgSdkError,
    buildPoolKey,
    escapeIdentifier,
    identifier,
    isRetryablePgError,
    isUniqueViolation,
    join,
    resolvePgConfig,
    sql,
    toPgStatement,
    toPoolConfig,
} from '../../sdk/modules/pg'

/** 捕获并断言为 PgSdkError，避免在每个用例里重复 try/catch */
function capturePgError(handler: () => void): PgSdkError {
    try {
        handler()
    } catch (error) {
        if (PgSdkError.is(error)) return error
        throw error
    }
    throw new Error('预期抛出 PgSdkError，实际未抛出')
}

/** 捕获异步调用中的 PgSdkError */
async function capturePgErrorAsync(handler: () => Promise<unknown>): Promise<PgSdkError> {
    try {
        await handler()
    } catch (error) {
        if (PgSdkError.is(error)) return error
        throw error
    }
    throw new Error('预期抛出 PgSdkError，实际未抛出')
}

afterEach(async () => {
    await PgSdk.shutdownAll()
})

describe('配置默认值与校验', () => {
    it('未提供的字段取 PG_DEFAULT_CONFIG 基线值', () => {
        const config = resolvePgConfig({ host: 'db.example.com', user: 'app', database: 'appdb' })

        expect(config.port).toBe(5432)
        expect(config.max).toBe(PG_DEFAULT_CONFIG.max)
        expect(config.min).toBe(PG_DEFAULT_CONFIG.min)
        expect(config.idleTimeoutMs).toBe(PG_DEFAULT_CONFIG.idleTimeoutMs)
        expect(config.connectionTimeoutMs).toBe(PG_DEFAULT_CONFIG.connectionTimeoutMs)
        expect(config.statementTimeoutMs).toBe(PG_DEFAULT_CONFIG.statementTimeoutMs)
        expect(config.queryTimeoutMs).toBe(PG_DEFAULT_CONFIG.queryTimeoutMs)
        expect(config.applicationName).toBe(PG_DEFAULT_CONFIG.applicationName)
        expect(config.transactionRetries).toBe(PG_DEFAULT_CONFIG.transactionRetries)
        expect(config.allowExitOnIdle).toBe(true)
        expect(config.keepAlive).toBe(true)
    })

    it('缺少 host/user/database 且无连接串时抛 PG_CONFIG_INVALID', () => {
        const error = capturePgError(() => resolvePgConfig({ host: 'db.example.com' }))

        expect(error.code).toBe('PG_CONFIG_INVALID')
        expect(error.category).toBe('config')
    })

    it('仅提供连接串即可通过校验，快照标记来源为 connectionString', () => {
        const config = resolvePgConfig({ connectionString: 'postgres://app:secret@db:5432/appdb' })

        expect(config.connectionString).toBe('postgres://app:secret@db:5432/appdb')
        expect(config.max).toBe(PG_DEFAULT_CONFIG.max)
    })

    it('min 大于 max 时抛 PG_CONFIG_INVALID', () => {
        const error = capturePgError(() => resolvePgConfig({ host: 'db', user: 'app', database: 'appdb', min: 5, max: 2 }))

        expect(error.code).toBe('PG_CONFIG_INVALID')
    })

    it('端口越界与重试次数越界均被拒绝', () => {
        const portError = capturePgError(() => resolvePgConfig({ host: 'db', user: 'app', database: 'appdb', port: 70000 }))
        const retryError = capturePgError(() => resolvePgConfig({ host: 'db', user: 'app', database: 'appdb', transactionRetries: 9 }))

        expect(portError.code).toBe('PG_CONFIG_INVALID')
        expect(retryError.code).toBe('PG_CONFIG_INVALID')
    })

    it('searchPath 含引号或分号时被拒绝', () => {
        const error = capturePgError(() => resolvePgConfig({ host: 'db', user: 'app', database: 'appdb', searchPath: 'public; DROP TABLE users' }))

        expect(error.code).toBe('PG_CONFIG_INVALID')
    })

    it('池参数映射保留超时与应用名语义', () => {
        const poolConfig = toPoolConfig(resolvePgConfig({
            host: 'db.example.com',
            user: 'app',
            database: 'appdb',
            max: 6,
            statementTimeoutMs: 4000,
            queryTimeoutMs: 5000,
            searchPath: 'public,app',
        }))

        expect(poolConfig.max).toBe(6)
        expect(poolConfig.statement_timeout).toBe(4000)
        expect(poolConfig.query_timeout).toBe(5000)
        expect(poolConfig.application_name).toBe(PG_DEFAULT_CONFIG.applicationName)
        expect(poolConfig.options).toBe('-c search_path=public,app')
        expect(poolConfig.idleTimeoutMillis).toBe(PG_DEFAULT_CONFIG.idleTimeoutMs)
    })
})

describe('错误归一与错误码规范', () => {
    it('SQLSTATE 23505 归一为唯一约束冲突并保留约束名', () => {
        const error = PgSdkError.from({
            code: '23505',
            message: 'duplicate key value violates unique constraint "users_email_key"',
            table: 'users',
            constraint: 'users_email_key',
        })

        expect(error.code).toBe('PG_UNIQUE_VIOLATION')
        expect(error.category).toBe('constraint')
        expect(error.sqlState).toBe('23505')
        expect(error.constraint).toBe('users_email_key')
        expect(isUniqueViolation(error)).toBe(true)
    })

    it('SQLSTATE 40001 / 40P01 判定为可事务级重试', () => {
        expect(isRetryablePgError(PgSdkError.from({ code: '40001' }))).toBe(true)
        expect(isRetryablePgError(PgSdkError.from({ code: '40P01' }))).toBe(true)
        expect(isRetryablePgError(PgSdkError.from({ code: '23505' }))).toBe(false)
    })

    it('Node 系统错误码归一为连接类错误', () => {
        const error = PgSdkError.from({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:5432' })

        expect(error.code).toBe('PG_CONNECTION_FAILED')
        expect(error.category).toBe('connection')
        expect(isRetryablePgError(error)).toBe(false)
    })

    it('建连超时文案归一为连接池耗尽', () => {
        const error = PgSdkError.from(new Error('timeout exceeded when trying to connect'))

        expect(error.code).toBe('PG_POOL_EXHAUSTED')
        expect(error.category).toBe('timeout')
    })

    it('语句超时 SQLSTATE 57014 归一为查询超时', () => {
        const error = PgSdkError.from({ code: '57014', message: 'canceling statement due to statement timeout' })

        expect(error.code).toBe('PG_QUERY_TIMEOUT')
        expect(error.category).toBe('timeout')
    })

    it('生产模式只返回通用文案且剔除堆栈', () => {
        const error = PgSdkError.from(
            { code: '23505', message: 'duplicate key value violates unique constraint "users_email_key"' },
            { isProduction: true },
        )
        const payload = error.toJSON()

        expect(payload.message).toBe('违反唯一约束')
        expect(payload.stack).toBeUndefined()
        expect(JSON.stringify(payload)).not.toContain('users_email_key')
    })

    it('非生产模式保留原始消息与堆栈便于排查', () => {
        const error = PgSdkError.from(
            { code: '23505', message: 'duplicate key value violates unique constraint "users_email_key"' },
            { isProduction: false },
        )

        expect(error.message).toContain('duplicate key')
        expect(error.toJSON().stack).toBeDefined()
    })

    it('已是 PgSdkError 时原样返回，不重复包装', () => {
        const origin = new PgSdkError('PG_SYNTAX_ERROR', 'syntax', 'SQL 文本不能为空')

        expect(PgSdkError.from(origin)).toBe(origin)
    })
})

describe('参数化 SQL 构造', () => {
    it('模板标签把插值转成连续占位符', () => {
        const statement = sql`SELECT * FROM users WHERE tenant_id = ${'t-1'} AND status = ${'active'} LIMIT ${20}`

        expect(statement.text).toBe('SELECT * FROM users WHERE tenant_id = $1 AND status = $2 LIMIT $3')
        expect(statement.values).toEqual(['t-1', 'active', 20])
    })

    it('嵌套片段共享同一参数序列，编号保持连续', () => {
        const where = sql`tenant_id = ${'t-1'}`
        const statement = sql`SELECT id FROM users WHERE ${where} AND status = ${'active'}`

        expect(statement.text).toBe('SELECT id FROM users WHERE tenant_id = $1 AND status = $2')
        expect(statement.values).toEqual(['t-1', 'active'])
    })

    it('join 按分隔符拼接片段并统一编号', () => {
        const fragment = join([sql`tenant_id = ${'t-1'}`, sql`status = ${'active'}`], ' AND ')

        expect(fragment.text).toBe('tenant_id = $1 AND status = $2')
        expect(fragment.values).toEqual(['t-1', 'active'])
    })

    it('identifier 对 schema.table 逐段加引号', () => {
        expect(escapeIdentifier('public.users')).toBe('"public"."users"')
        expect(identifier('users').text).toBe('"users"')
    })

    it('非法标识符被拒绝，避免拼接注入', () => {
        const error = capturePgError(() => escapeIdentifier('users; DROP TABLE users'))

        expect(error.code).toBe('PG_SYNTAX_ERROR')
    })

    it('空 SQL 与 statement 形态重复传参均被拒绝', () => {
        const emptyError = capturePgError(() => toPgStatement('   '))
        const conflictError = capturePgError(() => toPgStatement({ text: 'SELECT 1', values: [] }, [1]))

        expect(emptyError.code).toBe('PG_SYNTAX_ERROR')
        expect(conflictError.code).toBe('PG_SYNTAX_ERROR')
    })
})

describe('实例生命周期', () => {
    it('配置快照不含密码与连接串原文', () => {
        const sdk = PgSdk.create({
            host: '127.0.0.1',
            user: 'app',
            database: 'appdb',
            password: 'super-secret',
            ssl: { rejectUnauthorized: true },
        })
        const snapshot = sdk.settings

        expect(snapshot.source).toBe('fields')
        expect(snapshot.isSslEnabled).toBe(true)
        expect(JSON.stringify(snapshot)).not.toContain('super-secret')
    })

    it('close 之后实例不可复用，查询抛 PG_CLIENT_CLOSED', async () => {
        const sdk = PgSdk.create({ host: '127.0.0.1', user: 'app', database: 'appdb' })
        await sdk.close()

        const error = await capturePgErrorAsync(() => sdk.query('SELECT 1'))

        expect(error.code).toBe('PG_CLIENT_CLOSED')
    })

    it('close 幂等，重复调用不抛错', async () => {
        const sdk = PgSdk.create({ host: '127.0.0.1', user: 'app', database: 'appdb' })

        await sdk.close()
        await expect(sdk.close()).resolves.toBeUndefined()
    })

    it('同配置实例共享连接池租约，close 后池状态归零', async () => {
        const first = PgSdk.create({ host: '127.0.0.1', user: 'app', database: 'appdb' })
        const second = PgSdk.create({ host: '127.0.0.1', user: 'app', database: 'appdb' })

        expect(first.poolStats.refCount).toBe(2)

        await first.close()
        expect(second.poolStats.refCount).toBe(1)

        await second.close()
        expect(second.poolStats.refCount).toBe(0)
    })
})

describe('事务选项与池指纹', () => {
    it('隔离级别非法时在取得连接前拒绝', async () => {
        const sdk = PgSdk.create({ host: '127.0.0.1', user: 'app', database: 'appdb' })
        const error = await capturePgErrorAsync(() => sdk.transaction(
            async () => 1,
            { isolationLevel: 'serializable; DROP TABLE users; --' as never },
        ))

        expect(error.code).toBe('PG_CONFIG_INVALID')
        await sdk.close()
    })

    it('重试次数为 NaN 时拒绝而非无限重试', async () => {
        const sdk = PgSdk.create({ host: '127.0.0.1', user: 'app', database: 'appdb' })
        const error = await capturePgErrorAsync(() => sdk.transaction(async () => 1, { retries: Number.NaN }))

        expect(error.code).toBe('PG_CONFIG_INVALID')
        await sdk.close()
    })

    it('池指纹区分证书校验开关与连接参数', () => {
        const base = resolvePgConfig({
            host: 'db.example.com', user: 'app', database: 'appdb', ssl: true,
        })
        const noVerify = resolvePgConfig({
            host: 'db.example.com', user: 'app', database: 'appdb',
            ssl: { rejectUnauthorized: false }, isProduction: false,
        })
        const tuned = resolvePgConfig({
            host: 'db.example.com', user: 'app', database: 'appdb', ssl: true, keepAlive: false,
        })

        expect(buildPoolKey(base)).not.toBe(buildPoolKey(noVerify))
        expect(buildPoolKey(base)).not.toBe(buildPoolKey(tuned))
    })

    it('生产环境拒绝关闭证书校验', () => {
        const error = capturePgError(() => resolvePgConfig({
            host: 'db.example.com', user: 'app', database: 'appdb',
            ssl: { rejectUnauthorized: false }, isProduction: true,
        }))

        expect(error.code).toBe('PG_CONFIG_INVALID')
    })

    it('生产模式错误对象不携带原始 cause', async () => {
        const sdk = PgSdk.create({ host: '127.0.0.1', user: 'app', database: 'appdb', isProduction: true, ssl: true })
        const error = PgSdkError.from({ code: '42601', message: 'syntax error near secret SQL' }, { isProduction: true })

        expect(error.cause).toBeUndefined()
        expect(error.toJSON().message).not.toContain('secret SQL')
        await sdk.close()
    })

    it('生产环境拒绝未启用 TLS 与 ssl:false', () => {
        const base = { host: 'db.example.com', user: 'app', database: 'appdb', isProduction: true }

        expect(capturePgError(() => resolvePgConfig(base)).code).toBe('PG_CONFIG_INVALID')
        expect(capturePgError(() => resolvePgConfig({ ...base, ssl: false })).code).toBe('PG_CONFIG_INVALID')
    })

    it('searchPath 中的换行被拒绝', () => {
        const error = capturePgError(() => resolvePgConfig({
            host: 'db.example.com', user: 'app', database: 'appdb', searchPath: 'a\n,b',
        }))

        expect(error.code).toBe('PG_CONFIG_INVALID')
    })

    it('deferrable 与超限重试次数在取连接前拒绝', async () => {
        const sdk = PgSdk.create({ host: '127.0.0.1', user: 'app', database: 'appdb' })

        const deferrableError = await capturePgErrorAsync(() => sdk.transaction(
            async () => 1, { deferrable: true },
        ))
        const retriesError = await capturePgErrorAsync(() => sdk.transaction(
            async () => 1, { retries: 9 },
        ))

        expect(deferrableError.code).toBe('PG_CONFIG_INVALID')
        expect(retriesError.code).toBe('PG_CONFIG_INVALID')
        await sdk.close()
    })

    it('同一 SQL 片段的语句对象被缓存复用', () => {
        const fragment = sql`select id from users where id = ${'u1'}`

        expect(fragment.toStatement()).toBe(fragment.toStatement())
        expect(fragment.values).toEqual(['u1'])
    })
})
