/**
 * PostgreSQL 命名空间键值 Store：单表承载 JSONB 数据与 expire_at 过期列，全部操作以参数化 SQL 完成。
 * 复用约定：executor 传入 PgSdk 或事务上下文即可共享同一连接策略；表名经标识符转义校验，
 * 命名空间与主键走 $n 参数，字段名经白名单校验后再作为参数传入 JSONB 函数。
 * 关键约束：条件更新与条件自增在单条 UPDATE 内完成，避免先读后写导致并发超发；
 * 已过期记录在读取与条件更新时一律视为不存在，insert 允许接管过期记录；
 * 写操作返回受影响行数、以 RETURNING 行数为准，不依赖驱动 rowCount 的可空语义。
 */
import {
    DEFAULT_PG_KV_TABLE,
    type PgKvStore,
    type PgKvStoreOptions,
    type PgKvWriteOptions,
} from './types'
import { escapeIdentifier } from '../sql'

/** JSONB 字段名白名单：字段名来自代码常量，仍校验后再作为参数传入 */
const FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u

/** 判断普通对象：排除 null 与数组 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 绑定一个参数并返回其占位符：调用顺序即占位符编号，避免手工数 $n */
function bind(params: unknown[], value: unknown): string {
    params.push(value)
    return `$${String(params.length)}`
}

/** 序列化写入记录：JSONB 列以 JSON 文本参数写入，避免隐式对象转换差异 */
function serialize(record: Record<string, unknown>): string {
    const text = JSON.stringify(record)
    if (typeof text !== 'string') {
        throw new Error('写入值无法序列化为 JSON')
    }
    return text
}

/** 校验命名空间与主键非空 */
function assertKey(namespace: string, id: string): void {
    if (namespace.length === 0 || id.length === 0) {
        throw new Error('namespace 与 id 不能为空')
    }
}

/** 校验字段名：必须是合法标识符，再以参数形式送入 JSONB 函数 */
function assertField(field: string): void {
    if (!FIELD_NAME_PATTERN.test(field)) {
        throw new Error(`非法字段名：${field}`)
    }
}

/** 校验数值参数为有限数字 */
function assertFiniteNumber(value: number, label: string): void {
    if (!Number.isFinite(value)) {
        throw new Error(`${label} 必须是有限数字`)
    }
}

/** 归一过期时间：undefined 表示不改列，null 表示永不过期，数字必须有限 */
function normalizeExpireAt(options: PgKvWriteOptions | undefined): number | null | undefined {
    if (options === undefined || options.expireAt === undefined) return undefined
    const value = options.expireAt
    if (value === null) return null
    if (typeof value === 'number' && Number.isFinite(value)) return value
    throw new Error('expireAt 必须是有限数字或 null')
}

/** 构造 SET 子句中的过期列赋值：未指定 expireAt 时不改动原值 */
function bindExpireSet(params: unknown[], options: PgKvWriteOptions | undefined): string {
    const expireAt = normalizeExpireAt(options)
    if (expireAt === undefined) return ''
    return `, expire_at = ${bind(params, expireAt)}`
}

/** 收窄存储记录 data 列：非对象视为数据损坏直接抛错 */
function readData(value: unknown): Record<string, unknown> {
    if (!isRecord(value)) {
        throw new Error('存储记录 data 不是对象')
    }
    return value
}

/**
 * 生成建表与清理索引 SQL：由迁移或初始化流程执行，Store 运行时不做 DDL。
 * @param table 表名，缺省 cloudbaseone_kv；含 schema 时仅索引名取末段
 * @returns 建表与索引语句列表
 */
export function buildPgKvSchemaSql(table = DEFAULT_PG_KV_TABLE): readonly string[] {
    const qualified = escapeIdentifier(table)
    const lastSegment = table.split('.').at(-1)
    const baseName = lastSegment === undefined || lastSegment.length === 0 ? DEFAULT_PG_KV_TABLE : lastSegment
    const indexName = escapeIdentifier(`${baseName}_expire_idx`)
    return [
        `CREATE TABLE IF NOT EXISTS ${qualified} (namespace TEXT NOT NULL, id TEXT NOT NULL, data JSONB NOT NULL, expire_at BIGINT, updated_at BIGINT NOT NULL, PRIMARY KEY (namespace, id))`,
        `CREATE INDEX IF NOT EXISTS ${indexName} ON ${qualified} (expire_at) WHERE expire_at IS NOT NULL`,
    ]
}

/**
 * 创建 PostgreSQL 键值 Store。
 * @param options 执行器、可选表名与时钟
 * @returns 命名空间键值能力，供幂等、熔断、配额、锁定与令牌适配器复用
 */
export function createPgKvStore(options: PgKvStoreOptions): PgKvStore {
    const { executor } = options
    const table = escapeIdentifier(options.table ?? DEFAULT_PG_KV_TABLE)
    const clock = options.now ?? ((): number => Date.now())

    async function get(namespace: string, id: string): Promise<Record<string, unknown> | null> {
        assertKey(namespace, id)
        const params: unknown[] = []
        const sql = [
            `SELECT data FROM ${table}`,
            `WHERE namespace = ${bind(params, namespace)} AND id = ${bind(params, id)}`,
            `AND (expire_at IS NULL OR expire_at > ${bind(params, clock())}) LIMIT 1`,
        ].join(' ')
        const result = await executor.query(sql, params)
        const row = result.rows[0]
        if (row === undefined) return null
        return readData(row['data'])
    }

    async function set(
        namespace: string,
        id: string,
        value: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<void> {
        assertKey(namespace, id)
        const expireAt = normalizeExpireAt(writeOptions)
        const params: unknown[] = []
        const sql = `INSERT INTO ${table} AS kv (namespace, id, data, expire_at, updated_at) VALUES (${bind(params, namespace)}, ${bind(params, id)}, ${bind(params, serialize(value))}::jsonb, ${bind(params, expireAt ?? null)}, ${bind(params, clock())}) ON CONFLICT (namespace, id) DO UPDATE SET data = EXCLUDED.data, expire_at = EXCLUDED.expire_at, updated_at = EXCLUDED.updated_at`
        await executor.query(sql, params)
    }

    async function insert(
        namespace: string,
        id: string,
        value: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<boolean> {
        assertKey(namespace, id)
        const expireAt = normalizeExpireAt(writeOptions)
        const params: unknown[] = []
        const nsPlaceholder = bind(params, namespace)
        const idPlaceholder = bind(params, id)
        const dataPlaceholder = bind(params, serialize(value))
        const expirePlaceholder = bind(params, expireAt ?? null)
        const nowPlaceholder = bind(params, clock())
        const sql = `INSERT INTO ${table} AS kv (namespace, id, data, expire_at, updated_at) VALUES (${nsPlaceholder}, ${idPlaceholder}, ${dataPlaceholder}::jsonb, ${expirePlaceholder}, ${nowPlaceholder}) ON CONFLICT (namespace, id) DO UPDATE SET data = EXCLUDED.data, expire_at = EXCLUDED.expire_at, updated_at = EXCLUDED.updated_at WHERE kv.expire_at IS NOT NULL AND kv.expire_at <= ${nowPlaceholder} RETURNING id`
        const result = await executor.query(sql, params)
        return result.rows.length > 0
    }

    async function update(
        namespace: string,
        id: string,
        patch: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<number> {
        assertKey(namespace, id)
        const params: unknown[] = []
        const nsPlaceholder = bind(params, namespace)
        const idPlaceholder = bind(params, id)
        const nowPlaceholder = bind(params, clock())
        const patchPlaceholder = bind(params, serialize(patch))
        const expireSet = bindExpireSet(params, writeOptions)
        const sql = `UPDATE ${table} AS kv SET data = kv.data || ${patchPlaceholder}::jsonb, updated_at = ${nowPlaceholder}${expireSet} WHERE kv.namespace = ${nsPlaceholder} AND kv.id = ${idPlaceholder} AND (kv.expire_at IS NULL OR kv.expire_at > ${nowPlaceholder}) RETURNING id`
        const result = await executor.query(sql, params)
        return result.rows.length
    }

    async function updateWhereCount(
        namespace: string,
        id: string,
        condition: Record<string, unknown>,
        patch: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<number> {
        assertKey(namespace, id)
        const params: unknown[] = []
        const nsPlaceholder = bind(params, namespace)
        const idPlaceholder = bind(params, id)
        const nowPlaceholder = bind(params, clock())
        const patchPlaceholder = bind(params, serialize(patch))
        const expireSet = bindExpireSet(params, writeOptions)
        const conditionPlaceholder = bind(params, serialize(condition))
        const sql = `UPDATE ${table} AS kv SET data = kv.data || ${patchPlaceholder}::jsonb, updated_at = ${nowPlaceholder}${expireSet} WHERE kv.namespace = ${nsPlaceholder} AND kv.id = ${idPlaceholder} AND (kv.expire_at IS NULL OR kv.expire_at > ${nowPlaceholder}) AND kv.data @> ${conditionPlaceholder}::jsonb RETURNING id`
        const result = await executor.query(sql, params)
        return result.rows.length
    }

    async function updateWhere(
        namespace: string,
        id: string,
        condition: Record<string, unknown>,
        patch: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<number> {
        return updateWhereCount(namespace, id, condition, patch, writeOptions)
    }

    async function replaceWhere(
        namespace: string,
        id: string,
        condition: Record<string, unknown>,
        patch: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<boolean> {
        return (await updateWhereCount(namespace, id, condition, patch, writeOptions)) === 1
    }

    async function updateWhereCompare(
        namespace: string,
        id: string,
        field: string,
        value: number,
        operator: '<' | '>',
        patch: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<number> {
        assertKey(namespace, id)
        assertField(field)
        assertFiniteNumber(value, '比较值')
        const params: unknown[] = []
        const nsPlaceholder = bind(params, namespace)
        const idPlaceholder = bind(params, id)
        const nowPlaceholder = bind(params, clock())
        const patchPlaceholder = bind(params, serialize(patch))
        const expireSet = bindExpireSet(params, writeOptions)
        const fieldPlaceholder = bind(params, field)
        const valuePlaceholder = bind(params, value)
        const sql = `UPDATE ${table} AS kv SET data = kv.data || ${patchPlaceholder}::jsonb, updated_at = ${nowPlaceholder}${expireSet} WHERE kv.namespace = ${nsPlaceholder} AND kv.id = ${idPlaceholder} AND (kv.expire_at IS NULL OR kv.expire_at > ${nowPlaceholder}) AND jsonb_typeof(kv.data -> ${fieldPlaceholder}::text) = 'number' AND (kv.data ->> ${fieldPlaceholder}::text)::numeric ${operator} ${valuePlaceholder}::numeric RETURNING id`
        const result = await executor.query(sql, params)
        return result.rows.length
    }

    async function updateWhereLt(
        namespace: string,
        id: string,
        field: string,
        value: number,
        patch: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<number> {
        return updateWhereCompare(namespace, id, field, value, '<', patch, writeOptions)
    }

    async function updateWhereGt(
        namespace: string,
        id: string,
        field: string,
        value: number,
        patch: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<number> {
        return updateWhereCompare(namespace, id, field, value, '>', patch, writeOptions)
    }

    async function inc(
        namespace: string,
        id: string,
        field: string,
        delta: number,
        initial: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<void> {
        assertField(field)
        assertFiniteNumber(delta, '增量')
        await insert(namespace, id, { ...initial, [field]: 0 }, writeOptions)
        const params: unknown[] = []
        const nsPlaceholder = bind(params, namespace)
        const idPlaceholder = bind(params, id)
        const nowPlaceholder = bind(params, clock())
        const fieldPlaceholder = bind(params, field)
        const deltaPlaceholder = bind(params, delta)
        const sql = `UPDATE ${table} AS kv SET data = jsonb_set(kv.data, ARRAY[${fieldPlaceholder}::text], to_jsonb(COALESCE((kv.data ->> ${fieldPlaceholder}::text)::numeric, 0) + ${deltaPlaceholder}::numeric)), updated_at = ${nowPlaceholder} WHERE kv.namespace = ${nsPlaceholder} AND kv.id = ${idPlaceholder} AND (kv.expire_at IS NULL OR kv.expire_at > ${nowPlaceholder}) RETURNING id`
        await executor.query(sql, params)
    }

    async function incWhereLessThan(
        namespace: string,
        id: string,
        field: string,
        delta: number,
        limit: number,
    ): Promise<number> {
        assertKey(namespace, id)
        assertField(field)
        assertFiniteNumber(delta, '增量')
        assertFiniteNumber(limit, '上限')
        const params: unknown[] = []
        const nsPlaceholder = bind(params, namespace)
        const idPlaceholder = bind(params, id)
        const nowPlaceholder = bind(params, clock())
        const fieldPlaceholder = bind(params, field)
        const deltaPlaceholder = bind(params, delta)
        const limitPlaceholder = bind(params, limit)
        const sql = `UPDATE ${table} AS kv SET data = jsonb_set(kv.data, ARRAY[${fieldPlaceholder}::text], to_jsonb((kv.data ->> ${fieldPlaceholder}::text)::numeric + ${deltaPlaceholder}::numeric)), updated_at = ${nowPlaceholder} WHERE kv.namespace = ${nsPlaceholder} AND kv.id = ${idPlaceholder} AND (kv.expire_at IS NULL OR kv.expire_at > ${nowPlaceholder}) AND jsonb_typeof(kv.data -> ${fieldPlaceholder}::text) = 'number' AND (kv.data ->> ${fieldPlaceholder}::text)::numeric < ${limitPlaceholder}::numeric RETURNING id`
        const result = await executor.query(sql, params)
        return result.rows.length
    }

    async function decIfExists(namespace: string, id: string, field: string): Promise<number> {
        assertKey(namespace, id)
        assertField(field)
        const params: unknown[] = []
        const nsPlaceholder = bind(params, namespace)
        const idPlaceholder = bind(params, id)
        const nowPlaceholder = bind(params, clock())
        const fieldPlaceholder = bind(params, field)
        const sql = `UPDATE ${table} AS kv SET data = jsonb_set(kv.data, ARRAY[${fieldPlaceholder}::text], to_jsonb((kv.data ->> ${fieldPlaceholder}::text)::numeric - 1)), updated_at = ${nowPlaceholder} WHERE kv.namespace = ${nsPlaceholder} AND kv.id = ${idPlaceholder} AND (kv.expire_at IS NULL OR kv.expire_at > ${nowPlaceholder}) AND jsonb_typeof(kv.data -> ${fieldPlaceholder}::text) = 'number' AND (kv.data ->> ${fieldPlaceholder}::text)::numeric > 0 RETURNING id`
        const result = await executor.query(sql, params)
        return result.rows.length
    }

    async function remove(namespace: string, id: string): Promise<number> {
        assertKey(namespace, id)
        const params: unknown[] = []
        const sql = `DELETE FROM ${table} WHERE namespace = ${bind(params, namespace)} AND id = ${bind(params, id)} RETURNING id`
        const result = await executor.query(sql, params)
        return result.rows.length
    }

    async function removeWhere(
        namespace: string,
        id: string,
        condition: Record<string, unknown>,
    ): Promise<number> {
        assertKey(namespace, id)
        const params: unknown[] = []
        const nsPlaceholder = bind(params, namespace)
        const idPlaceholder = bind(params, id)
        const conditionPlaceholder = bind(params, serialize(condition))
        const sql = `DELETE FROM ${table} AS kv WHERE kv.namespace = ${nsPlaceholder} AND kv.id = ${idPlaceholder} AND kv.data @> ${conditionPlaceholder}::jsonb RETURNING id`
        const result = await executor.query(sql, params)
        return result.rows.length
    }

    async function removeExpired(limit: number): Promise<number> {
        if (!Number.isSafeInteger(limit) || limit <= 0) {
            throw new Error('limit 必须是正整数')
        }
        const params: unknown[] = []
        const sql = `DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE expire_at IS NOT NULL AND expire_at <= ${bind(params, clock())} LIMIT ${bind(params, limit)}) RETURNING id`
        const result = await executor.query(sql, params)
        return result.rows.length
    }

    return {
        get,
        set,
        insert,
        update,
        updateWhere,
        replaceWhere,
        updateWhereLt,
        updateWhereGt,
        inc,
        incWhereLessThan,
        decIfExists,
        remove,
        removeWhere,
        removeExpired,
    }
}
