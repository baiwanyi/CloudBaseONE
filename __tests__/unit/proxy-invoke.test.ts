/**
 * cloudbase 链式代理单元测试：治理前置、票据签发、上游响应透传与状态写回。
 * 复用约定：会话校验与治理装配通过 vi.mock 注入可控替身，上游调用用 fetch 桩返回包络，
 * 请求经 cloudbase 入口发出以覆盖真实路由与包络归一；断言只针对代理侧职责。
 * 关键约束：幂等重放不得调用上游；上游失败必须回滚配额并累计熔断；写回失败不阻断响应。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HttpResponse } from '../../packages/runtime/src/middleware'
import { main } from '../../cloudfunctions/cloudbase/index'
import { governanceCircuitOpen } from '../../cloudfunctions/cloudbase/lib/governance-errors'
import { resetProxyGovernanceForTest } from '../../cloudfunctions/cloudbase/routes/handlers/proxyInvoke'

/** 治理替身：vi.mock 会被提升，替身必须在 vi.hoisted 中构造 */
const mocks = vi.hoisted(() => {
    const limiter = { take: vi.fn(), reset: vi.fn() }
    const quota = { consume: vi.fn(), release: vi.fn(), readCount: vi.fn() }
    const idempotency = { claim: vi.fn(), complete: vi.fn(), fail: vi.fn() }
    const circuit = { assertClosed: vi.fn(), success: vi.fn(), failure: vi.fn(), reset: vi.fn() }
    const governance = {
        limiter,
        quota: vi.fn(() => quota),
        idempotency,
        circuit,
        resolveTier: vi.fn(() => 'read'),
    }
    const verifySessionRequest = vi.fn()
    return { limiter, quota, idempotency, circuit, governance, verifySessionRequest }
})
const { limiter, quota, idempotency, circuit, governance, verifySessionRequest } = mocks

vi.mock('../../cloudfunctions/cloudbase/lib/deviceAuth', () => ({ verifySessionRequest: mocks.verifySessionRequest }))
vi.mock('../../cloudfunctions/cloudbase/lib/store', () => ({ createStore: vi.fn(() => ({})) }))
vi.mock('../../cloudfunctions/cloudbase/lib/governance', () => ({
    createGovernance: vi.fn(() => mocks.governance),
    circuitScopes: vi.fn((account: string, action: string) => [`${account}:*`, `${account}:${action}`]),
}))

/** 构造代理请求事件 */
function proxyEvent(
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
    requestContext: Record<string, string> | null = null,
): Record<string, unknown> {
    return {
        httpMethod: 'POST',
        path: '/device/proxy/v1/invoke',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        ...(requestContext === null ? {} : { requestContext }),
    }
}

/** 解析代理响应 */
function parseResponse(response: HttpResponse): Record<string, unknown> {
    return JSON.parse(response.body) as Record<string, unknown>
}

/** 构造上游成功包络 */
function upstreamSuccess(): Record<string, unknown> {
    return {
        ok: true,
        requestId: 'upstream-request',
        action: 'menu.get',
        data: { errcode: 0 },
        error: null,
        meta: { attempts: 1, durationMs: 10 },
    }
}

beforeEach(() => {
    vi.clearAllMocks()
    resetProxyGovernanceForTest()
    verifySessionRequest.mockResolvedValue({
        client: {
            _id: 'client-1',
            status: 'active',
            actions: ['menu.*'],
            accounts: ['zhai-main'],
            qps: 5,
            burst: 10,
            dailyQuota: { read: 100, write: 100, upload: 10, publish: 10 },
        },
        isDegraded: false,
    })
    limiter.take.mockReturnValue(undefined)
    quota.consume.mockResolvedValue(undefined)
    quota.release.mockResolvedValue(undefined)
    idempotency.claim.mockResolvedValue({ kind: 'claim', recordId: 'record-1' })
    idempotency.complete.mockResolvedValue(undefined)
    idempotency.fail.mockResolvedValue(undefined)
    circuit.assertClosed.mockResolvedValue(undefined)
    circuit.success.mockResolvedValue(undefined)
    circuit.failure.mockResolvedValue(undefined)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        status: 200,
        json: async () => upstreamSuccess(),
    }))
})

describe('cloudbase 链式代理', () => {
    it('成功后签发票据、透传响应并写回幂等与熔断', async () => {
        const response = await main(proxyEvent(
            { account: 'zhai-main', action: 'menu.get' },
            { authorization: 'Bearer session-token' },
        ))
        const payload = parseResponse(response)

        expect(response.statusCode).toBe(200)
        expect(payload['ok']).toBe(true)
        expect(payload['requestId']).not.toBe('upstream-request')
        expect(verifySessionRequest).toHaveBeenCalledWith({
            sessionToken: 'session-token',
            action: 'menu.get',
            account: 'zhai-main',
        })
        expect(limiter.take).toHaveBeenCalledWith('client-1', 5, 10)
        expect(circuit.assertClosed).toHaveBeenCalledWith(['zhai-main:*', 'zhai-main:menu.get'])
        expect(quota.consume).toHaveBeenCalledWith('read', null)
        expect(idempotency.claim).toHaveBeenCalledWith('client-1', 'menu.get', null, expect.any(String))

        const [url, init] = vi.mocked(fetch).mock.calls[0] ?? []
        expect(url).toBe('https://test-env.service.tcloudbase.com/wechat/v1/invoke')
        const headers = (init as RequestInit).headers as Record<string, string>
        expect(headers['x-wx-internal-ticket']).toBeTypeOf('string')
        expect(headers['x-wx-client-ip']).toBe('')
        expect(init?.body).toBe(JSON.stringify({ account: 'zhai-main', action: 'menu.get' }))
        expect(idempotency.complete).toHaveBeenCalledWith('record-1', 'menu.get', { errcode: 0 })
        expect(circuit.success).toHaveBeenCalledWith(['zhai-main:*', 'zhai-main:menu.get'])
    })

    it('网关注入来源 IP 时按原值签票据并透传', async () => {
        const response = await main(proxyEvent(
            { account: 'zhai-main', action: 'menu.get' },
            { authorization: 'Bearer session-token' },
            { sourceIp: '10.2.3.4' },
        ))
        expect(response.statusCode).toBe(200)

        const [, init] = vi.mocked(fetch).mock.calls[0] ?? []
        const headers = (init as RequestInit).headers as Record<string, string>
        expect(headers['x-wx-client-ip']).toBe('10.2.3.4')
        const token = headers['x-wx-internal-ticket'] ?? ''
        const claims = JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>
        expect(claims['clientIp']).toBe('10.2.3.4')
    })

    it('上游失败时回滚配额并累计熔断', async () => {
        vi.mocked(fetch).mockResolvedValueOnce({
            status: 200,
            json: async () => ({
                ok: false,
                requestId: 'upstream-request',
                action: 'menu.get',
                data: null,
                error: {
                    code: 'UPSTREAM_UNAVAILABLE',
                    errcode: 45009,
                    message: '接口调用超过当日额度',
                    retryable: false,
                },
                meta: { attempts: 1, durationMs: 10, upstreamKind: 'quota', upstreamErrcode: 45009 },
            }),
        } as Response)

        const response = await main(proxyEvent(
            { account: 'zhai-main', action: 'menu.get' },
            { authorization: 'Bearer session-token' },
        ))
        const payload = parseResponse(response)

        expect(response.statusCode).toBe(200)
        expect(payload['ok']).toBe(false)
        expect(idempotency.fail).toHaveBeenCalledWith('record-1', 'UPSTREAM_UNAVAILABLE')
        expect(quota.release).toHaveBeenCalledWith('read', null)
        expect(circuit.failure).toHaveBeenCalledWith(['zhai-main:*', 'zhai-main:menu.get'], 45009, 'quota')
    })

    it('幂等重放直接返回而不调用上游', async () => {
        idempotency.claim.mockResolvedValueOnce({ kind: 'replay', data: { article_id: 'cached' } })

        const response = await main(proxyEvent(
            { account: 'zhai-main', action: 'menu.get' },
            { authorization: 'Bearer session-token' },
        ))
        const payload = parseResponse(response)
        const meta = payload['meta'] as Record<string, unknown>

        expect(response.statusCode).toBe(200)
        expect(payload['data']).toEqual({ article_id: 'cached' })
        expect(meta['replayed']).toBe(true)
        expect(fetch).not.toHaveBeenCalled()
        expect(quota.release).not.toHaveBeenCalled()
    })

    it('缺少会话令牌时返回 401', async () => {
        const response = await main(proxyEvent({ account: 'zhai-main', action: 'menu.get' }))
        const payload = parseResponse(response)
        const error = payload['error'] as Record<string, unknown>

        expect(response.statusCode).toBe(401)
        expect(error['code']).toBe('AUTH_INVALID')
        expect(fetch).not.toHaveBeenCalled()
    })

    it('非幂等写动作缺少幂等键时返回 400', async () => {
        governance.resolveTier.mockReturnValueOnce('write')
        const response = await main(proxyEvent(
            { account: 'zhai-main', action: 'draft.add' },
            { authorization: 'Bearer session-token' },
        ))
        const payload = parseResponse(response)
        const error = payload['error'] as Record<string, unknown>

        expect(response.statusCode).toBe(400)
        expect(error['code']).toBe('IDEMPOTENCY_KEY_REQUIRED')
        expect(fetch).not.toHaveBeenCalled()
    })

    it('熔断打开时返回 503 且不调用上游', async () => {
        circuit.assertClosed.mockRejectedValueOnce(governanceCircuitOpen(60))
        const response = await main(proxyEvent(
            { account: 'zhai-main', action: 'menu.get' },
            { authorization: 'Bearer session-token' },
        ))
        const payload = parseResponse(response)
        const error = payload['error'] as Record<string, unknown>

        expect(response.statusCode).toBe(503)
        expect(error['code']).toBe('CIRCUIT_OPEN')
        expect(fetch).not.toHaveBeenCalled()
    })
})
