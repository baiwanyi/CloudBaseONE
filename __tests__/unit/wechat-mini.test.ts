/**
 * 小程序域包单元测试：能力白名单、固定域名客户端、错误归一与 access_token 管理。
 * 复用约定：客户端通过注入 fetch 断言请求形状，令牌管理通过内存存储与基编解码器验证并发锁与退避，
 * 不访问真实微信接口与数据库。
 * 关键约束：未登记能力必须拒绝、域名不得被调用方改写；令牌只以密文落库；
 * 刷新失败有旧凭据时降级返回，无旧凭据时上抛；退避期间不得重复请求上游。
 */
import { describe, expect, it } from 'vitest'
import {
    createAccessTokenManager,
    createMiniWechatClient,
    getMiniCapability,
    listMiniCapabilityNames,
    MINI_API_BASE_URL,
    type AccessTokenStore,
    type MiniCapabilityName,
    type MiniWechatCallOptions,
    type MiniWechatCallResult,
    type MiniWechatClient,
    WechatApiError,
} from '../../packages/wechat-mini/src'
import { refreshBackoffMs } from '../../packages/wechat-mp/src/token'

/** 内存令牌存储：按主键保存记录并支持条件更新 */
function createMemoryTokenStore(): { readonly store: AccessTokenStore; readonly records: Map<string, Record<string, unknown>> } {
    const records = new Map<string, Record<string, unknown>>()
    const store: AccessTokenStore = {
        get: async (id): Promise<Record<string, unknown> | null> => records.get(id) ?? null,
        insert: async (id, value): Promise<boolean> => {
            if (records.has(id)) return false
            records.set(id, value)
            return true
        },
        updateWhereLt: async (id, field, value, patch): Promise<number> => {
            const current = records.get(id)
            if (current === undefined) return 0
            const currentValue = current[field]
            if (typeof currentValue !== 'number' || currentValue >= value) return 0
            records.set(id, { ...current, ...patch })
            return 1
        },
        update: async (id, patch): Promise<number> => {
            const current = records.get(id)
            if (current === undefined) return 0
            records.set(id, { ...current, ...patch })
            return 1
        },
    }
    return { store, records }
}

/** 基编解码器：验证令牌以密文落库 */
const base64Codec = {
    seal: (plain: string): string => Buffer.from(plain, 'utf8').toString('base64'),
    open: (cipher: string): string => Buffer.from(cipher, 'base64').toString('utf8'),
}

/** 构造返回固定载荷的 fetch 桩 */
function jsonFetch(payload: unknown, status = 200): (input?: string, init?: RequestInit) => Promise<Response> {
    return async (): Promise<Response> => new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })
}

/** 令牌管理器用的客户端桩：记录调用并返回固定 token */
function createTokenClient(): {
    readonly client: MiniWechatClient
    readonly calls: MiniWechatCallOptions[]
    readonly fail: { isFail: boolean }
} {
    const calls: MiniWechatCallOptions[] = []
    const fail = { isFail: false }
    const client: MiniWechatClient = {
        call: async (options): Promise<MiniWechatCallResult> => {
            calls.push(options)
            if (fail.isFail) {
                throw new WechatApiError({ code: 'WECHAT_NETWORK_ERROR', message: '微信接口网络异常', retryable: true, kind: 'network' })
            }
            return {
                payload: { access_token: `TK-${String(calls.length)}`, expires_in: 7200 },
                raw: null,
                contentType: 'application/json',
            }
        },
    }
    return { client, calls, fail }
}

/** 构造令牌管理器测试依赖 */
function createTokenFixture(): {
    readonly manager: ReturnType<typeof createAccessTokenManager>
    readonly clientFixture: ReturnType<typeof createTokenClient>
    readonly records: Map<string, Record<string, unknown>>
} {
    const clientFixture = createTokenClient()
    const memory = createMemoryTokenStore()
    const manager = createAccessTokenManager({
        appId: 'wx_test',
        appSecret: 'secret_test',
        store: memory.store,
        codec: base64Codec,
        client: clientFixture.client,
    })
    return { manager, clientFixture, records: memory.records }
}

describe('小程序能力白名单', () => {
    it('已登记能力返回固定路径，未登记与路径注入一律拒绝', () => {
        expect(getMiniCapability('security.msgSecCheck')).toMatchObject({
            method: 'POST',
            path: '/wxa/msg_sec_check',
            requiresToken: true,
        })
        expect(getMiniCapability('https://evil.example.com/steal')).toBeNull()
        expect(getMiniCapability('../../etc/passwd')).toBeNull()
        expect(listMiniCapabilityNames()).toContain('token.stable')
    })
})

describe('小程序客户端', () => {
    it('GET 能力把参数与 token 拼进官方域名 URL', async () => {
        let captured = ''
        const client = createMiniWechatClient({
            timeoutMs: 1_000,
            fetchImpl: async (input): Promise<Response> => {
                captured = input
                return jsonFetch({ errcode: 0, access_token: 'TK' })()
            },
        })

        await client.call({
            capability: 'token.normal',
            params: { grant_type: 'client_credential', appid: 'wx_test', secret: 's' },
        })

        expect(captured.startsWith(`${MINI_API_BASE_URL}/cgi-bin/token?`)).toBe(true)
        expect(captured).toContain('grant_type=client_credential')
    })

    it('POST 能力以 JSON 提交并注入 access_token', async () => {
        let captured = ''
        let initOptions: RequestInit | undefined
        const client = createMiniWechatClient({
            timeoutMs: 1_000,
            fetchImpl: async (input, init): Promise<Response> => {
                captured = input
                initOptions = init
                return jsonFetch({ errcode: 0, trace_id: 't1' })()
            },
        })

        const result = await client.call({
            capability: 'security.msgSecCheck',
            accessToken: 'TK',
            params: { content: 'hello' },
        })

        expect(captured).toBe(`${MINI_API_BASE_URL}/wxa/msg_sec_check?access_token=TK`)
        expect(initOptions?.method).toBe('POST')
        expect(initOptions?.body).toBe(JSON.stringify({ content: 'hello' }))
        expect(result.payload).toEqual({ errcode: 0, trace_id: 't1' })
    })

    it('缺 token 与未登记能力一律拒绝', async () => {
        const client = createMiniWechatClient({ timeoutMs: 1_000, fetchImpl: jsonFetch({ errcode: 0 }) })

        await expect(client.call({ capability: 'security.msgSecCheck', params: {} }))
            .rejects.toMatchObject({ code: 'WECHAT_TOKEN_MISSING' })
        await expect(client.call({ capability: 'https://evil.example.com/x' as MiniCapabilityName }))
            .rejects.toMatchObject({ code: 'CAPABILITY_UNKNOWN' })
    })

    it('errcode 与 HTTP 错误归一为 WechatApiError', async () => {
        const errcodeClient = createMiniWechatClient({ timeoutMs: 1_000, fetchImpl: jsonFetch({ errcode: 40001 }) })
        await expect(errcodeClient.call({ capability: 'token.normal', params: {} }))
            .rejects.toMatchObject({ code: 'WECHAT_TOKEN_INVALID', errcode: 40001, retryable: true })

        const httpClient = createMiniWechatClient({ timeoutMs: 1_000, fetchImpl: jsonFetch({}, 502) })
        await expect(httpClient.call({ capability: 'token.normal', params: {} }))
            .rejects.toMatchObject({ code: 'WECHAT_HTTP_ERROR', kind: 'network', retryable: true })
    })

    it('raw 能力按 content-type 返回二进制', async () => {
        const client = createMiniWechatClient({
            timeoutMs: 1_000,
            fetchImpl: async (): Promise<Response> => new Response(new Uint8Array([1, 2, 3]), {
                status: 200,
                headers: { 'Content-Type': 'image/png' },
            }),
        })

        const result = await client.call({ capability: 'wxacode.getUnlimited', accessToken: 'TK', params: { scene: 'a' } })

        expect(result.payload).toBeNull()
        expect(Array.from(result.raw ?? [])).toEqual([1, 2, 3])
        expect(result.contentType).toBe('image/png')
    })

    it('超时配置非法时构造期拒绝', () => {
        expect(() => createMiniWechatClient({ timeoutMs: 50 })).toThrow('请求超时必须是 100–60000 的整数')
    })
})

describe('小程序 access_token 管理', () => {
    it('首次获取请求稳定版接口、密文落库，第二次命中本地缓存', async () => {
        const { manager, clientFixture, records } = createTokenFixture()

        const token = await manager.get()
        expect(token).toBe('TK-1')
        expect(clientFixture.calls).toHaveLength(1)
        expect(clientFixture.calls[0]?.capability).toBe('token.stable')
        expect(clientFixture.calls[0]?.params).toEqual({
            grant_type: 'client_credential',
            appid: 'wx_test',
            secret: 'secret_test',
            force_refresh: false,
        })

        const record = records.get('wechat-mini-access-token-wx_test')
        expect(record?.['tokenCipher']).toBe(Buffer.from('TK-1', 'utf8').toString('base64'))
        expect(JSON.stringify(record)).not.toContain('TK-1')

        expect(await manager.get()).toBe('TK-1')
        expect(clientFixture.calls).toHaveLength(1)
        expect(await manager.readState()).toMatchObject({ hasToken: true, stale: false, failCount: 0 })
    })

    it('force 跳过缓存并请求强制刷新，invalidate 后状态变为过期', async () => {
        const { manager, clientFixture } = createTokenFixture()

        await manager.get()
        expect(await manager.get({ force: true })).toBe('TK-2')
        expect(clientFixture.calls).toHaveLength(2)
        expect(clientFixture.calls[1]?.params).toMatchObject({ force_refresh: true })

        await manager.invalidate()
        expect(await manager.readState()).toMatchObject({ stale: true, hasToken: true })
    })

    it('刷新失败但有旧凭据时降级返回旧值并记录退避，退避期间不再请求上游', async () => {
        const { manager, clientFixture, records } = createTokenFixture()

        expect(await manager.get()).toBe('TK-1')
        clientFixture.fail.isFail = true
        const beforeFail = Date.now()
        expect(await manager.get({ force: true })).toBe('TK-1')
        expect(clientFixture.calls).toHaveLength(2)

        const record = records.get('wechat-mini-access-token-wx_test')
        expect(record?.['failCount']).toBe(1)
        expect(record?.['lastErrorCode']).toBe('WECHAT_NETWORK_ERROR')
        expect(Number(record?.['lockUntil'])).toBeGreaterThanOrEqual(beforeFail + refreshBackoffMs(1))

        const callsBeforeWait = clientFixture.calls.length
        expect(await manager.get({ force: true })).toBe('TK-1')
        expect(clientFixture.calls).toHaveLength(callsBeforeWait)
    })

    it('无旧凭据时刷新失败向上抛错', async () => {
        const clientFixture = createTokenClient()
        clientFixture.fail.isFail = true
        const memory = createMemoryTokenStore()
        const manager = createAccessTokenManager({
            appId: 'wx_test',
            appSecret: 'secret_test',
            store: memory.store,
            codec: base64Codec,
            client: clientFixture.client,
        })

        await expect(manager.get()).rejects.toMatchObject({ code: 'WECHAT_NETWORK_ERROR' })
        expect(memory.records.get('wechat-mini-access-token-wx_test')?.['failCount']).toBe(1)
    })
})
