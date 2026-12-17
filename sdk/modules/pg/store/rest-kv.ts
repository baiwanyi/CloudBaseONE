/**
 * PostgreSQL PostgREST 持久化 Store：经 app.rdb().rpc() 调用数据库函数完成原子 KV 操作。
 * 复用约定：与 createPgKvStore 返回同一 PgKvStore 契约，幂等/熔断/配额/锁定/令牌/限流适配器直接复用；
 * RPC 函数由迁移 SQL 创建（scripts/pg/migrations/20261217130000_cloudbaseone_kv_rpc.sql），
 * 非 void 返回统一包装为 jsonb 对象（20261217140000_cloudbaseone_kv_rpc_wrap.sql）。
 * 关键约束：参数名与数据库函数完全一致，全部经 RPC JSON 参数传递不拼接 SQL；数据形态严格收窄，
 * 非预期响应抛 CloudBaseSdkError；官方客户端会把 false/0/null 标量归一为 {}，因此必须读取包装字段；
 * 云函数内优先用 createCloudBasePgRestRpc(app) 接入（个人版无 pg 直连）。
 */
import type { CloudBaseApp } from '../../../core'
import type { PgKvStore, PgKvWriteOptions } from './types'
import { CloudBaseSdkError, isRecord } from '../../../core'

/** JSONB 字段名白名单：与 PgStore 一致，字段名来自代码常量 */
const FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u

/** PostgREST RPC 响应：与官方 rdb().rpc() 的 { data, error } 结构一致 */
export interface PgRestRpcResponse {
    readonly data: unknown
    readonly error: unknown
}

/** RPC 调用端口：由调用方注入（测试可用桩实现） */
export interface PgRestRpcClient {
    readonly rpc: (functionName: string, params: Record<string, unknown>) => Promise<PgRestRpcResponse>
}

/** createPgRestKvStore 选项 */
export interface PgRestKvStoreOptions {
    readonly rpc: PgRestRpcClient
}

/** 校验命名空间与主键非空 */
function assertKey(namespace: string, id: string): void {
    if (namespace.length === 0 || id.length === 0) {
        throw new Error('namespace 与 id 不能为空')
    }
}

/** 校验字段名：必须是合法标识符 */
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

/** 校验并归一过期时间：undefined 表示不改列，null 表示永不过期，数字必须有限 */
function normalizeExpireAt(options: PgKvWriteOptions | undefined): number | null | undefined {
    if (options === undefined || options.expireAt === undefined) return undefined
    const value = options.expireAt
    if (value === null) return null
    if (typeof value === 'number' && Number.isFinite(value)) return value
    throw new Error('expireAt 必须是有限数字或 null')
}

/** 读取 RPC 错误的可读信息 */
function readErrorMessage(error: unknown): string {
    if (error instanceof Error && error.message.length > 0) return error.message
    if (isRecord(error)) {
        const message = error['message']
        if (typeof message === 'string' && message.length > 0) return message
    }
    return '未知错误'
}

/** 响应形态不合法错误 */
function invalidResponse(functionName: string, expected: string): CloudBaseSdkError {
    return new CloudBaseSdkError('PG_REST_RESPONSE_INVALID', 'database', `RPC ${functionName} 返回形态不合法：期望${expected}`)
}

/** 读取 jsonb 包装对象（非 void RPC 统一返回对象，避免 falsy 标量被客户端归一为 {}） */
function readEnvelope(functionName: string, data: unknown): Record<string, unknown> {
    if (!isRecord(data)) throw invalidResponse(functionName, '包装对象')
    return data
}

/** 读取 get 包装结果：{"data": 对象或 null} */
function readRecordOrNull(functionName: string, data: unknown): Record<string, unknown> | null {
    const envelope = readEnvelope(functionName, data)
    if (!('data' in envelope)) throw invalidResponse(functionName, '包含 data 字段的包装对象')
    const value = envelope['data']
    if (value === null) return null
    if (!isRecord(value)) throw invalidResponse(functionName, 'data 为对象或 null')
    return value
}

/** 读取布尔字段包装结果：{"inserted": bool} / {"replaced": bool} */
function readBooleanField(functionName: string, data: unknown, field: string): boolean {
    const envelope = readEnvelope(functionName, data)
    const value = envelope[field]
    if (typeof value === 'boolean') return value
    throw invalidResponse(functionName, `包含布尔字段 ${field} 的包装对象`)
}

/** 读取计数包装结果：{"count": 数字} */
function readCount(functionName: string, data: unknown): number {
    const envelope = readEnvelope(functionName, data)
    const value = envelope['count']
    if (typeof value === 'number' && Number.isFinite(value)) return value
    throw invalidResponse(functionName, '包含数字字段 count 的包装对象')
}

/**
 * 创建基于 PostgREST RPC 的 KV Store。
 * @param options RPC 调用端口
 * @returns 与 createPgKvStore 同契约的 PgKvStore
 */
export function createPgRestKvStore(options: PgRestKvStoreOptions): PgKvStore {
    const { rpc } = options

    async function callRpc(functionName: string, params: Record<string, unknown>): Promise<unknown> {
        const response = await rpc.rpc(functionName, params)
        if (response.error !== null && response.error !== undefined) {
            throw new CloudBaseSdkError(
                'PG_REST_RPC_FAILED',
                'database',
                `${functionName} 执行失败：${readErrorMessage(response.error)}`,
                { cause: response.error },
            )
        }
        return response.data
    }

    /** 构造 update 类函数的过期列参数 */
    function expirePatch(options2: PgKvWriteOptions | undefined): { p_set_expire: boolean; p_expire_at: number | null } {
        const expireAt = normalizeExpireAt(options2)
        return expireAt === undefined ? { p_set_expire: false, p_expire_at: null } : { p_set_expire: true, p_expire_at: expireAt }
    }

    async function get(namespace: string, id: string): Promise<Record<string, unknown> | null> {
        assertKey(namespace, id)
        const data = await callRpc('cb_kv_get', { p_namespace: namespace, p_id: id })
        return readRecordOrNull('cb_kv_get', data)
    }

    async function set(
        namespace: string,
        id: string,
        value: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<void> {
        assertKey(namespace, id)
        const expireAt = normalizeExpireAt(writeOptions) ?? null
        await callRpc('cb_kv_set', { p_namespace: namespace, p_id: id, p_data: value, p_expire_at: expireAt })
    }

    async function insert(
        namespace: string,
        id: string,
        value: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<boolean> {
        assertKey(namespace, id)
        const expireAt = normalizeExpireAt(writeOptions) ?? null
        const data = await callRpc('cb_kv_insert', {
            p_namespace: namespace,
            p_id: id,
            p_data: value,
            p_expire_at: expireAt,
        })
        return readBooleanField('cb_kv_insert', data, 'inserted')
    }

    async function update(
        namespace: string,
        id: string,
        patch: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<number> {
        assertKey(namespace, id)
        const data = await callRpc('cb_kv_update', {
            p_namespace: namespace,
            p_id: id,
            p_patch: patch,
            ...expirePatch(writeOptions),
        })
        return readCount('cb_kv_update', data)
    }

    async function updateWhere(
        namespace: string,
        id: string,
        condition: Record<string, unknown>,
        patch: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<number> {
        assertKey(namespace, id)
        const data = await callRpc('cb_kv_update_where', {
            p_namespace: namespace,
            p_id: id,
            p_condition: condition,
            p_patch: patch,
            ...expirePatch(writeOptions),
        })
        return readCount('cb_kv_update_where', data)
    }

    async function replaceWhere(
        namespace: string,
        id: string,
        condition: Record<string, unknown>,
        patch: Record<string, unknown>,
        writeOptions?: PgKvWriteOptions,
    ): Promise<boolean> {
        assertKey(namespace, id)
        const data = await callRpc('cb_kv_replace_where', {
            p_namespace: namespace,
            p_id: id,
            p_condition: condition,
            p_patch: patch,
            ...expirePatch(writeOptions),
        })
        return readBooleanField('cb_kv_replace_where', data, 'replaced')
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
        const functionName = operator === '<' ? 'cb_kv_update_where_lt' : 'cb_kv_update_where_gt'
        const data = await callRpc(functionName, {
            p_namespace: namespace,
            p_id: id,
            p_field: field,
            p_value: value,
            p_patch: patch,
            ...expirePatch(writeOptions),
        })
        return readCount(functionName, data)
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
        assertKey(namespace, id)
        assertField(field)
        assertFiniteNumber(delta, '增量')
        const expireAt = normalizeExpireAt(writeOptions) ?? null
        await callRpc('cb_kv_inc', {
            p_namespace: namespace,
            p_id: id,
            p_field: field,
            p_delta: delta,
            p_initial: initial,
            p_expire_at: expireAt,
        })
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
        const data = await callRpc('cb_kv_inc_where_less', {
            p_namespace: namespace,
            p_id: id,
            p_field: field,
            p_delta: delta,
            p_limit: limit,
        })
        return readCount('cb_kv_inc_where_less', data)
    }

    async function decIfExists(namespace: string, id: string, field: string): Promise<number> {
        assertKey(namespace, id)
        assertField(field)
        const data = await callRpc('cb_kv_dec_if_exists', { p_namespace: namespace, p_id: id, p_field: field })
        return readCount('cb_kv_dec_if_exists', data)
    }

    async function remove(namespace: string, id: string): Promise<number> {
        assertKey(namespace, id)
        const data = await callRpc('cb_kv_remove', { p_namespace: namespace, p_id: id })
        return readCount('cb_kv_remove', data)
    }

    async function removeWhere(namespace: string, id: string, condition: Record<string, unknown>): Promise<number> {
        assertKey(namespace, id)
        const data = await callRpc('cb_kv_remove_where', { p_namespace: namespace, p_id: id, p_condition: condition })
        return readCount('cb_kv_remove_where', data)
    }

    async function removeExpired(limit: number): Promise<number> {
        if (!Number.isSafeInteger(limit) || limit <= 0) {
            throw new Error('limit 必须是正整数')
        }
        const data = await callRpc('cb_kv_remove_expired', { p_limit: limit })
        return readCount('cb_kv_remove_expired', data)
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

/**
 * 用 CloudBaseApp 的官方 app.rdb() 构造 PostgREST RPC 端口。
 * @param app CloudBaseApp 实例（云函数内使用 getInstance 获取）
 * @returns 可直接传给 createPgRestKvStore 的 RPC 端口
 */
export function createCloudBasePgRestRpc(app: CloudBaseApp): PgRestRpcClient {
    return {
        rpc: async (functionName: string, params: Record<string, unknown>): Promise<PgRestRpcResponse> => {
            const raw: unknown = app.raw
            const rdb: unknown =
                raw !== null && (typeof raw === 'object' || typeof raw === 'function')
                    ? Reflect.get(raw, 'rdb')
                    : undefined
            if (typeof rdb !== 'function') {
                throw new CloudBaseSdkError('PG_REST_UNAVAILABLE', 'database', '当前 SDK 不支持 app.rdb()')
            }
            const client: unknown = Reflect.apply(rdb, raw, [])
            if ((typeof client !== 'object' && typeof client !== 'function') || client === null) {
                throw new CloudBaseSdkError('PG_REST_UNAVAILABLE', 'database', 'app.rdb() 未返回客户端')
            }
            const rpcMethod: unknown = Reflect.get(client, 'rpc')
            if (typeof rpcMethod !== 'function') {
                throw new CloudBaseSdkError('PG_REST_UNAVAILABLE', 'database', '关系数据库客户端缺少 rpc 方法')
            }
            const builder: unknown = Reflect.apply(rpcMethod, client, [functionName, params])
            const response: unknown = await (builder)
            if (!isRecord(response)) {
                throw new CloudBaseSdkError('PG_REST_RESPONSE_INVALID', 'database', '关系数据库 RPC 响应不是对象')
            }
            return { data: response['data'], error: response['error'] }
        },
    }
}

/**
 * 用 CloudBaseApp 构造基于 PostgREST RPC 的 KV Store（云函数内替代 createPgKvStore 的可用实现）。
 * @param app CloudBaseApp 实例
 */
export function createCloudBasePgRestKvStore(app: CloudBaseApp): PgKvStore {
    return createPgRestKvStore({ rpc: createCloudBasePgRestRpc(app) })
}
