/**
 * PostgreSQL PostgREST Store 单元测试：RPC 函数与参数映射、标量/对象响应收窄、
 * 过期列开关语义、错误归一与 CloudBaseApp 接入。
 * 复用约定：通过桩 RPC 记录函数名与参数并返回固定响应，不访问真实数据库；
 * CloudBaseApp 接入用 js-sdk 测试桩提供 app.raw.rdb()，不加载真实 SDK。
 * 关键约束：函数名与参数名必须与数据库 RPC 完全一致；非预期响应形态必须抛 PG_REST_RESPONSE_INVALID；
 * 非法字段/limit 在 RPC 调用前拒绝。
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { resetMockSdk, setMockApp } from '../stubs/js-sdk'
import { CloudBaseApp, CloudBaseSdkError } from '../../sdk/core'
import {
    createCloudBasePgRestKvStore,
    createCloudBasePgRestRpc,
    createPgRestKvStore,
    type PgRestRpcResponse,
} from '../../sdk/modules/pg'

/** 单次 RPC 调用记录 */
interface RpcCall {
    readonly functionName: string
    readonly params: Record<string, unknown>
}

/** 构造可编程 RPC 桩：记录调用并委托 handler 返回响应 */
function createRpcStub(handler: (functionName: string, params: Record<string, unknown>) => PgRestRpcResponse | Promise<PgRestRpcResponse>): {
    readonly rpc: { readonly rpc: (functionName: string, params: Record<string, unknown>) => Promise<PgRestRpcResponse> }
    readonly calls: RpcCall[]
} {
    const calls: RpcCall[] = []
    return {
        calls,
        rpc: {
            rpc: async (functionName, params): Promise<PgRestRpcResponse> => {
                calls.push({ functionName, params })
                return handler(functionName, params)
            },
        },
    }
}

/** 断言异步调用抛出指定 code 的 CloudBaseSdkError */
async function expectSdkError(handler: () => Promise<unknown>, code: string): Promise<CloudBaseSdkError> {
    try {
        await handler()
    } catch (error) {
        if (error instanceof CloudBaseSdkError) {
            expect(error.code).toBe(code)
            return error
        }
        throw error
    }
    throw new Error(`预期抛出 CloudBaseSdkError(${code})，实际未抛出`)
}

describe('PostgREST KV Store 映射', () => {
    it('get 读取包装后的 jsonb 对象或 null，并归一非法响应与 RPC 错误', async () => {
        let response: PgRestRpcResponse = { data: { data: { v: 1 } }, error: null }
        const stub = createRpcStub(() => response)
        const kv = createPgRestKvStore({ rpc: stub.rpc })

        expect(await kv.get('ns', 'k')).toEqual({ v: 1 })
        expect(stub.calls[0]).toEqual({ functionName: 'cb_kv_get', params: { p_namespace: 'ns', p_id: 'k' } })
        response = { data: { data: null }, error: null }
        expect(await kv.get('ns', 'k')).toBeNull()
        response = { data: { data: {} }, error: null }
        expect(await kv.get('ns', 'k')).toEqual({})
        response = { data: { data: 'broken' }, error: null }
        await expectSdkError(() => kv.get('ns', 'k'), 'PG_REST_RESPONSE_INVALID')
        response = { data: {}, error: null }
        await expectSdkError(() => kv.get('ns', 'k'), 'PG_REST_RESPONSE_INVALID')
        response = { data: 'broken', error: null }
        await expectSdkError(() => kv.get('ns', 'k'), 'PG_REST_RESPONSE_INVALID')
        response = { data: null, error: { message: 'boom' } }
        const error = await expectSdkError(() => kv.get('ns', 'k'), 'PG_REST_RPC_FAILED')
        expect(error.message).toContain('boom')
    })

    it('set 与 insert 传参含过期列，insert 解析包装布尔返回', async () => {
        let response: PgRestRpcResponse = { data: { inserted: true }, error: null }
        const stub = createRpcStub(() => response)
        const kv = createPgRestKvStore({ rpc: stub.rpc })

        await kv.set('ns', 'k', { a: 1 })
        expect(stub.calls[0]).toEqual({
            functionName: 'cb_kv_set',
            params: { p_namespace: 'ns', p_id: 'k', p_data: { a: 1 }, p_expire_at: null },
        })
        await kv.set('ns', 'k', { a: 1 }, { expireAt: 5000 })
        expect(stub.calls[1]?.params['p_expire_at']).toBe(5000)

        expect(await kv.insert('ns', 'k', { a: 1 }, { expireAt: 6000 })).toBe(true)
        expect(stub.calls[2]).toEqual({
            functionName: 'cb_kv_insert',
            params: { p_namespace: 'ns', p_id: 'k', p_data: { a: 1 }, p_expire_at: 6000 },
        })
        response = { data: { inserted: false }, error: null }
        expect(await kv.insert('ns', 'k', { a: 2 })).toBe(false)
        response = { data: 1, error: null }
        await expectSdkError(() => kv.insert('ns', 'k', { a: 2 }), 'PG_REST_RESPONSE_INVALID')
        response = { data: {}, error: null }
        await expectSdkError(() => kv.insert('ns', 'k', { a: 2 }), 'PG_REST_RESPONSE_INVALID')
    })

    it('update/updateWhere/replaceWhere 正确表达过期列开关', async () => {
        let response: PgRestRpcResponse = { data: { count: 1 }, error: null }
        const stub = createRpcStub(() => response)
        const kv = createPgRestKvStore({ rpc: stub.rpc })

        expect(await kv.update('ns', 'k', { a: 1 })).toBe(1)
        expect(stub.calls[0]).toEqual({
            functionName: 'cb_kv_update',
            params: { p_namespace: 'ns', p_id: 'k', p_patch: { a: 1 }, p_set_expire: false, p_expire_at: null },
        })
        await kv.update('ns', 'k', { a: 1 }, { expireAt: 7000 })
        expect(stub.calls[1]?.params).toMatchObject({ p_set_expire: true, p_expire_at: 7000 })
        await kv.update('ns', 'k', { a: 1 }, { expireAt: null })
        expect(stub.calls[2]?.params).toMatchObject({ p_set_expire: true, p_expire_at: null })

        await kv.updateWhere('ns', 'k', { state: 'pending' }, { state: 'done' })
        expect(stub.calls[3]).toEqual({
            functionName: 'cb_kv_update_where',
            params: {
                p_namespace: 'ns',
                p_id: 'k',
                p_condition: { state: 'pending' },
                p_patch: { state: 'done' },
                p_set_expire: false,
                p_expire_at: null,
            },
        })
        response = { data: { replaced: true }, error: null }
        expect(await kv.replaceWhere('ns', 'k', { state: 'pending' }, { state: 'done' })).toBe(true)
        expect(stub.calls[4]?.functionName).toBe('cb_kv_replace_where')
        response = { data: { replaced: false }, error: null }
        expect(await kv.replaceWhere('ns', 'k', { state: 'pending' }, { state: 'done' })).toBe(false)
        response = { data: 2, error: null }
        await expectSdkError(() => kv.replaceWhere('ns', 'k', { state: 'pending' }, { state: 'done' }), 'PG_REST_RESPONSE_INVALID')
    })

    it('比较更新、自增、条件自增、条件自减与删除参数映射正确', async () => {
        const stub = createRpcStub((functionName): PgRestRpcResponse => ({
            data: functionName === 'cb_kv_replace_where'
                ? { replaced: true }
                : functionName === 'cb_kv_insert'
                    ? { inserted: true }
                    : { count: 1 },
            error: null,
        }))
        const kv = createPgRestKvStore({ rpc: stub.rpc })

        expect(await kv.updateWhereLt('ns', 'k', 'windowStart', 100, { failCount: 0 })).toBe(1)
        expect(stub.calls[0]).toEqual({
            functionName: 'cb_kv_update_where_lt',
            params: {
                p_namespace: 'ns',
                p_id: 'k',
                p_field: 'windowStart',
                p_value: 100,
                p_patch: { failCount: 0 },
                p_set_expire: false,
                p_expire_at: null,
            },
        })
        await kv.updateWhereGt('ns', 'k', 'failCount', 2, { reset: true })
        expect(stub.calls[1]?.functionName).toBe('cb_kv_update_where_gt')

        await kv.inc('ns', 'k', 'count', 1, { expireAt: 9000 }, { expireAt: 9000 })
        expect(stub.calls[2]).toEqual({
            functionName: 'cb_kv_inc',
            params: {
                p_namespace: 'ns',
                p_id: 'k',
                p_field: 'count',
                p_delta: 1,
                p_initial: { expireAt: 9000 },
                p_expire_at: 9000,
            },
        })
        expect(await kv.incWhereLessThan('ns', 'k', 'count', 1, 3)).toBe(1)
        expect(stub.calls[3]).toEqual({
            functionName: 'cb_kv_inc_where_less',
            params: { p_namespace: 'ns', p_id: 'k', p_field: 'count', p_delta: 1, p_limit: 3 },
        })
        expect(await kv.decIfExists('ns', 'k', 'count')).toBe(1)
        expect(stub.calls[4]?.functionName).toBe('cb_kv_dec_if_exists')

        expect(await kv.remove('ns', 'k')).toBe(1)
        expect(stub.calls[5]?.functionName).toBe('cb_kv_remove')
        expect(await kv.removeWhere('ns', 'k', { owner: 'o1' })).toBe(1)
        expect(stub.calls[6]).toEqual({
            functionName: 'cb_kv_remove_where',
            params: { p_namespace: 'ns', p_id: 'k', p_condition: { owner: 'o1' } },
        })
        expect(await kv.removeExpired(5)).toBe(1)
        expect(stub.calls[7]).toEqual({ functionName: 'cb_kv_remove_expired', params: { p_limit: 5 } })
    })

    it('零计数与空对象包装结果可被正确解包', async () => {
        const stub = createRpcStub((functionName): PgRestRpcResponse => ({
            data: functionName === 'cb_kv_remove_where'
                ? { count: 0 }
                : functionName === 'cb_kv_insert'
                    ? { inserted: false }
                    : { data: {} },
            error: null,
        }))
        const kv = createPgRestKvStore({ rpc: stub.rpc })

        expect(await kv.get('ns', 'k')).toEqual({})
        expect(await kv.insert('ns', 'k', {})).toBe(false)
        expect(await kv.removeWhere('ns', 'k', { v: 999 })).toBe(0)
    })

    it('非法入参在 RPC 调用前拒绝', async () => {
        const stub = createRpcStub(() => ({ data: 1, error: null }))
        const kv = createPgRestKvStore({ rpc: stub.rpc })

        await expect(kv.get('', 'k')).rejects.toThrow('namespace 与 id 不能为空')
        await expect(kv.incWhereLessThan('ns', 'k', 'bad field', 1, 3)).rejects.toThrow('非法字段名')
        await expect(kv.updateWhereLt('ns', 'k', 'count', Number.NaN, { a: 1 })).rejects.toThrow('比较值 必须是有限数字')
        await expect(kv.removeExpired(0)).rejects.toThrow('limit 必须是正整数')
        await expect(kv.update('ns', 'k', { a: 1 }, { expireAt: Number.POSITIVE_INFINITY })).rejects.toThrow('expireAt 必须是有限数字或 null')
        expect(stub.calls).toHaveLength(0)
    })
})

describe('CloudBaseApp 接入 app.rdb() 端口', () => {
    /** 可在用例间切换的 RPC 实现 */
    let rpcHandler: (functionName: string, params: Record<string, unknown>) => Promise<PgRestRpcResponse>
    let app: CloudBaseApp

    beforeAll(() => {
        resetMockSdk()
        setMockApp({
            rdb: (): Record<string, unknown> => ({
                rpc: async (functionName: string, params: Record<string, unknown>): Promise<PgRestRpcResponse> =>
                    rpcHandler(functionName, params),
            }),
        })
        app = CloudBaseApp.getInstance({ env: 'env-pg-rest-test', region: 'ap-shanghai', accessKey: 'test-key' })
    })

    beforeEach(() => {
        rpcHandler = async (): Promise<PgRestRpcResponse> => ({ data: null, error: null })
    })

    it('经 app.raw.rdb().rpc() 调用并解包响应', async () => {
        const calls: RpcCall[] = []
        rpcHandler = async (functionName, params): Promise<PgRestRpcResponse> => {
            calls.push({ functionName, params })
            return { data: { data: { v: 1 } }, error: null }
        }

        const client = createCloudBasePgRestRpc(app)
        const response = await client.rpc('cb_kv_get', { p_namespace: 'ns', p_id: 'k' })

        expect(response).toEqual({ data: { data: { v: 1 } }, error: null })
        expect(calls).toEqual([{ functionName: 'cb_kv_get', params: { p_namespace: 'ns', p_id: 'k' } }])
    })

    it('createCloudBasePgRestKvStore 走同一 RPC 端口', async () => {
        const stub = createRpcStub((functionName): PgRestRpcResponse => ({
            data: functionName === 'cb_kv_insert' ? { inserted: true } : { count: 1 },
            error: null,
        }))
        rpcHandler = async (functionName, params): Promise<PgRestRpcResponse> => {
            const result = await stub.rpc.rpc(functionName, params)
            return result
        }
        const kv = createCloudBasePgRestKvStore(app)

        expect(await kv.insert('ns', 'k', { a: 1 })).toBe(true)
        expect(await kv.update('ns', 'k', { a: 2 })).toBe(1)
        expect(stub.calls.map((call) => call.functionName)).toEqual(['cb_kv_insert', 'cb_kv_update'])
    })

    it('SDK 未提供 rdb 方法时抛出 PG_REST_UNAVAILABLE', async () => {
        resetMockSdk()
        setMockApp({})
        const noRdbApp = CloudBaseApp.getInstance({ env: 'env-pg-rest-no-rdb', region: 'ap-shanghai', accessKey: 'test-key' })

        await expectSdkError(
            () => createCloudBasePgRestRpc(noRdbApp).rpc('cb_kv_get', { p_namespace: 'ns', p_id: 'k' }),
            'PG_REST_UNAVAILABLE',
        )
    })
})
