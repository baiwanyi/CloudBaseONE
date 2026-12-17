/**
 * CloudBase 管理面能力单元测试：TCB 管理 API 签名调用与用量服务聚合、缓存、降级与熔断。
 * 复用约定：通过 vi.stubGlobal 注入 fetch 桩与内存存储，不访问真实管理面与数据库；
 * 用量服务按动作名返回固定响应，断言 DTO 聚合、缓存命中、凭据缺失与上游失败降级。
 * 关键约束：凭据缺失时不得请求上游且不得写缓存；上游连续网络失败达到阈值后必须熔断；
 * 管理 API 必须携带 TC3 签名头，上游 Response.Error 必须归一抛错。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    callTcbApi,
    classifyUpstreamFailure,
    createUsageCircuitBreaker,
    createUsageService,
    type TcbApiConfig,
    type UsageKvStore,
} from '../../packages/admin-api/src'
import type { CircuitStore } from '../../packages/runtime/src/middleware'

/** 测试配置：凭据齐全 */
const CONFIG: TcbApiConfig = {
    envId: 'env-test-1234',
    region: 'ap-shanghai',
    secretId: 'ak-test',
    secretKey: 'sk-test',
    secretToken: null,
}

/** 内存熔断存储：按主键保存记录并支持条件更新 */
function createMemoryCircuitStore(): CircuitStore {
    const records = new Map<string, Record<string, unknown>>()
    return {
        get: async (id): Promise<Record<string, unknown> | null> => records.get(id) ?? null,
        set: async (id, value): Promise<void> => {
            records.set(id, value)
        },
        insert: async (id, value): Promise<boolean> => {
            if (records.has(id)) return false
            records.set(id, value)
            return true
        },
        updateWhere: async (id, condition, value): Promise<number> => {
            const current = records.get(id)
            if (current === undefined) return 0
            const isMatched = Object.entries(condition).every(([key, expected]) => current[key] === expected)
            if (!isMatched) return 0
            records.set(id, { ...current, ...value })
            return 1
        },
        remove: async (id): Promise<number> => (records.delete(id) ? 1 : 0),
    }
}

/** 内存缓存存储：固定 current 单键 */
function createMemoryCache(): { readonly store: UsageKvStore; readonly map: Map<string, Record<string, unknown>> } {
    const map = new Map<string, Record<string, unknown>>()
    return {
        map,
        store: {
            read: async (): Promise<Record<string, unknown> | null> => map.get('current') ?? null,
            write: async (value): Promise<void> => {
                map.set('current', value)
            },
        },
    }
}

/** 构造动作响应：按 X-TC-Action 返回固定载荷 */
function createTcbFetch(payloads: Readonly<Record<string, Record<string, unknown>>>): {
    readonly fetchImpl: (input: string, init?: RequestInit) => Promise<Response>
    readonly calls: string[]
} {
    const calls: string[] = []
    const fetchImpl = async (_input: string, init?: RequestInit): Promise<Response> => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        const action = headers['X-TC-Action'] ?? ''
        calls.push(action)
        return new Response(JSON.stringify({ Response: payloads[action] ?? {} }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        })
    }
    return { fetchImpl, calls }
}

/** 构造完整的 TCB 聚合响应 */
function usagePayloads(): Record<string, Record<string, unknown>> {
    return {
        DescribeEnvAccountCircle: { StartTime: '2026-12-01', EndTime: '2026-12-31' },
        DescribeEnvs: {
            EnvList: [{ EnvId: 'env-test-1234', PackageId: 'baas_personal', PackageName: '个人版', Alias: '学习', Status: 'NORMAL' }],
        },
        DescribeBillingInfo: { EnvBillingInfoList: [{ ExpireTime: '2027-01-01', IsAutoRenew: true }] },
        DescribeCreditsUsage: { DeductValue: 100, PackageDeductValue: 20, ReportValue: 0, HistoryDeducted: 0 },
        DescribeCreditsUsageDetail: {
            Usages: [
                { Module: 'AI', CreditsValue: 30 },
                { Module: 'SCF', CreditsValue: 5 },
                { Module: 'COS', CreditsValue: 0 },
            ],
        },
        DescribeEnvPlans: { PlanList: [{ ResourceLimit: JSON.stringify({ Credits: { MaxSize: 40000 } }) }] },
    }
}

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('管理 API 调用', () => {
    it('携带 TC3 签名头并解包 Response', async () => {
        let capturedHeaders: Record<string, string> = {}
        let capturedBody = ''
        vi.stubGlobal('fetch', async (_input: string, init?: RequestInit): Promise<Response> => {
            capturedHeaders = (init?.headers ?? {}) as Record<string, string>
            capturedBody = typeof init?.body === 'string' ? init.body : ''
            return new Response(JSON.stringify({ Response: { Ok: true } }), { status: 200 })
        })

        const result = await callTcbApi<Record<string, unknown>>(CONFIG, 'DescribeEnvs', {})

        expect(result).toEqual({ Ok: true })
        expect(capturedHeaders['Authorization']).toContain('TC3-HMAC-SHA256 Credential=ak-test/')
        expect(capturedHeaders['X-TC-Action']).toBe('DescribeEnvs')
        expect(capturedHeaders['X-TC-Version']).toBe('2018-06-08')
        expect(capturedHeaders['X-TC-Region']).toBe('ap-shanghai')
        expect(capturedHeaders['X-TC-Token']).toBeUndefined()
        expect(JSON.parse(capturedBody)).toEqual({ EnvId: 'env-test-1234' })
    })

    it('HTTP 非 2xx 与 Response.Error 均归一抛错', async () => {
        vi.stubGlobal('fetch', async (): Promise<Response> => new Response('', { status: 502 }))
        await expect(callTcbApi(CONFIG, 'DescribeEnvs')).rejects.toThrow('TCB DescribeEnvs HTTP 502')

        vi.stubGlobal('fetch', async (): Promise<Response> => new Response(JSON.stringify({
            Response: { Error: { Code: 'AuthFailure.SignatureFailure' } },
        }), { status: 200 }))
        await expect(callTcbApi(CONFIG, 'DescribeEnvs')).rejects.toThrow('TCB DescribeEnvs 错误 AuthFailure.SignatureFailure')
    })

    it('凭据缺失时拒绝签名', async () => {
        await expect(callTcbApi({ ...CONFIG, secretKey: null }, 'DescribeEnvs')).rejects.toThrow('缺少 CLOUDBASE_SECRET_ID')
    })
})

describe('上游失败分类', () => {
    it('网络、权限、限频与业务类分别归类', () => {
        expect(classifyUpstreamFailure(new Error('TCB DescribeEnvs HTTP 500'))).toBe('network')
        expect(classifyUpstreamFailure(new Error('TCB DescribeEnvs HTTP 403'))).toBe('permission')
        expect(classifyUpstreamFailure(new Error('TCB DescribeEnvs 错误 RequestLimitExceeded'))).toBe('quota')
        expect(classifyUpstreamFailure(new Error('查询环境或资源点失败'))).toBe('business')
        expect(classifyUpstreamFailure('boom')).toBe('business')
    })
})

describe('用量服务', () => {
    it('聚合真实用量、写入缓存且第二次命中缓存', async () => {
        const { fetchImpl, calls } = createTcbFetch(usagePayloads())
        vi.stubGlobal('fetch', fetchImpl)
        const cache = createMemoryCache()
        const service = createUsageService({
            config: CONFIG,
            cache: cache.store,
            breaker: createUsageCircuitBreaker(createMemoryCircuitStore()),
        })

        const first = await service.getInfo()
        expect(first.isLive).toBe(true)
        expect(first.env.maskedEnvId).toBe('••••est-1234')
        expect(first.credits.quota).toBe(40000)
        expect(first.credits.remaining).toBe(39900)
        expect(first.credits.modules).toEqual([
            { module: 'AI', label: '大模型', credits: 30 },
            { module: 'SCF', label: '云函数', credits: 5 },
        ])
        expect(cache.map.get('current')?.['type']).toBe('current')

        const callsAfterFirst = calls.length
        const second = await service.getInfo()
        expect(second).toEqual(first)
        expect(calls.length).toBe(callsAfterFirst)
    })

    it('凭据缺失时返回降级快照且不请求上游、不写缓存', async () => {
        const { fetchImpl, calls } = createTcbFetch(usagePayloads())
        vi.stubGlobal('fetch', fetchImpl)
        const cache = createMemoryCache()
        const service = createUsageService({
            config: { ...CONFIG, secretId: null },
            cache: cache.store,
            breaker: createUsageCircuitBreaker(createMemoryCircuitStore()),
        })

        const data = await service.getInfo()

        expect(data.isLive).toBe(false)
        expect(data.fetchedAt).toBe(0)
        expect(calls).toHaveLength(0)
        expect(cache.map.size).toBe(0)
    })

    it('上游连续网络失败后熔断打开并不再请求', async () => {
        let count = 0
        vi.stubGlobal('fetch', async (): Promise<Response> => {
            count += 1
            return new Response('', { status: 500 })
        })
        const cache = createMemoryCache()
        const service = createUsageService({
            config: CONFIG,
            cache: cache.store,
            breaker: createUsageCircuitBreaker(createMemoryCircuitStore()),
        })

        for (let index = 0; index < 3; index += 1) {
            const data = await service.getInfo()
            expect(data.isLive).toBe(false)
        }
        const callsBeforeOpen = count
        const afterOpen = await service.getInfo()

        expect(afterOpen.isLive).toBe(false)
        expect(count).toBe(callsBeforeOpen)
        expect(cache.map.size).toBe(0)
    })
})
