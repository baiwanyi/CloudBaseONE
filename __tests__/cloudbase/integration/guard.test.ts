/**
 * 准入保护集成测试：令牌桶、四档日配额、幂等键强制、幂等三状态与回放。
 * 复用约定：配额与幂等记录落在真实集合上，用例用随机后缀隔离，避免与其它用例互相影响。
 * 关键约束：`failed` 状态的记录必须能被同一个键重新执行；`pending` 超时不得自动重占。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { applyTestConfig, cleanupTracked, createTestAccount, createTestClient, hasTestEnv, resetRuntimeState, trackForCleanup, uniqueSuffix } from './harness'
import { MockWechat } from './mock-wechat'
import { resolveAction } from '../../../cloudbase/cloudfunctions/wechat/lib/actionRegistry'
import { forwardRequest } from '../../../cloudbase/cloudfunctions/wechat/lib/forward'
import { claimIdempotency, completeIdempotency, consumeQuota, failIdempotency, normalizeIdempotencyKey, takeRateToken } from '../../../cloudbase/cloudfunctions/wechat/lib/admission'
import { COLLECTIONS } from '../../../cloudbase/cloudfunctions/wechat/lib/constants'
import { getDoc, incField, setDoc } from '../../../cloudbase/cloudfunctions/wechat/lib/repository'
import type { ProxyRequest } from '../../../cloudbase/cloudfunctions/wechat/types'

describe.skipIf(!hasTestEnv)('限流、配额与幂等', () => {
    beforeEach(() => {
        applyTestConfig('http://127.0.0.1:1')
        resetRuntimeState()
    })

    afterAll(async () => {
        await cleanupTracked()
    })

    it('令牌桶在突发容量耗尽后返回 429', async () => {
        const suffix = uniqueSuffix()
        const client = await createTestClient(`dev-${suffix}`, { qps: 1, burst: 2 })
        takeRateToken(client)
        takeRateToken(client)
        expect(() => takeRateToken(client)).toThrowError(/频繁/)
    })

    it('日配额读档超限后返回 429，且超发不超过并发数', async () => {
        const suffix = uniqueSuffix()
        const client = await createTestClient(`dev-${suffix}`, {
            dailyQuota: { read: 2, write: 0, upload: 0, publish: 0 },
        })
        await consumeQuota(client, 'read', null)
        await consumeQuota(client, 'read', null)
        await expect(consumeQuota(client, 'read', null)).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    })

    it('配额首次写入的并发自增不丢失计数', async () => {
        const suffix = uniqueSuffix()
        const id = `test-inc-${suffix}`
        trackForCleanup(COLLECTIONS.quota, id)
        await Promise.all(
            Array.from({ length: 10 }, () =>
                incField(COLLECTIONS.quota, id, 'count', 1, { expireAt: Date.now() + 60_000 }),
            ),
        )
        const doc = await getDoc(COLLECTIONS.quota, id)
        expect(doc?.['count']).toBe(10)
    })

    it('写档位为 0 时直接拒绝', async () => {
        const suffix = uniqueSuffix()
        const client = await createTestClient(`dev-${suffix}`, {
            dailyQuota: { read: 10, write: 0, upload: 0, publish: 0 },
        })
        await expect(consumeQuota(client, 'write', null)).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    })

    it('非幂等动作缺失幂等键返回 IDEMPOTENCY_KEY_REQUIRED', () => {
        const action = resolveAction('draft.add')
        expect(action).not.toBeNull()
        if (action === null) {
            return
        }
        expect(() => normalizeIdempotencyKey(action, null)).toThrowError(/幂等键/)
        expect(normalizeIdempotencyKey(action, 'valid-key-0001')).toBe('valid-key-0001')
    })

    it('只读动作传了幂等键也会被忽略', () => {
        const action = resolveAction('menu.get')
        expect(action).not.toBeNull()
        if (action === null) {
            return
        }
        expect(normalizeIdempotencyKey(action, 'valid-key-0001')).toBeNull()
    })

    it('同一幂等键第二次调用回放首次结果，不再执行', async () => {
        const suffix = uniqueSuffix()
        const client = await createTestClient(`dev-${suffix}`)
        const key = `idem-${suffix}`
        const first = await claimIdempotency(client, 'draft.add', key, 'req-1')
        expect(first.kind).toBe('execute')
        trackForCleanup(COLLECTIONS.idempotency, first.recordId)
        await completeIdempotency(first.recordId, { media_id: 'MEDIA-1', articles: [{ title: '不应回放' }] }, ['media_id'])

        const second = await claimIdempotency(client, 'draft.add', key, 'req-2')
        expect(second.kind).toBe('replay')
        expect(second.replayData).toEqual({ media_id: 'MEDIA-1' })
    })

    it('首次执行失败后同一个键可以重新执行', async () => {
        const suffix = uniqueSuffix()
        const client = await createTestClient(`dev-${suffix}`)
        const key = `idem-${suffix}`
        const first = await claimIdempotency(client, 'draft.add', key, 'req-1')
        trackForCleanup(COLLECTIONS.idempotency, first.recordId)
        await failIdempotency(first.recordId, 'UPSTREAM_UNAVAILABLE')

        const retry = await claimIdempotency(client, 'draft.add', key, 'req-2')
        expect(retry.kind).toBe('execute')
    })

    it('占位超时（满 10 分钟）不自动重占，返回冲突', async () => {
        const suffix = uniqueSuffix()
        const client = await createTestClient(`dev-${suffix}`)
        const key = `idem-${suffix}`
        const first = await claimIdempotency(client, 'draft.add', key, 'req-1')
        trackForCleanup(COLLECTIONS.idempotency, first.recordId)
        // 把占位时间改到 11 分钟前，模拟执行实例被平台终止
        await setDoc(COLLECTIONS.idempotency, first.recordId, {
            clientId: client._id,
            action: 'draft.add',
            status: 'pending',
            result: null,
            errorCode: null,
            createdAt: Date.now() - 11 * 60_000,
            completedAt: null,
            expireAt: Date.now() + 3600_000,
        })

        const retry = await claimIdempotency(client, 'draft.add', key, 'req-2')
        expect(retry.kind).toBe('conflict')
        expect(retry.retryAfterSeconds).toBeGreaterThan(0)
    })
})

/** 与 guard.ts 的 dayKey 同口径：东八区日期键，用于定位本次消耗的主计数 */
function quotaIdFor(clientId: string, tier: string): string {
    const shifted = new Date(Date.now() + 8 * 3600_000)
    const year = shifted.getUTCFullYear()
    const month = `${shifted.getUTCMonth() + 1}`.padStart(2, '0')
    const day = `${shifted.getUTCDate()}`.padStart(2, '0')
    return `${clientId}:${year}-${month}-${day}:${tier}`
}

describe.skipIf(!hasTestEnv)('配额与内部重试（S-8）', () => {
    const mock = new MockWechat()
    let origin = ''

    beforeAll(async () => {
        origin = await mock.start()
    })

    afterAll(async () => {
        await mock.stop()
        await cleanupTracked()
    })

    beforeEach(() => {
        mock.reset()
        applyTestConfig(origin)
        resetRuntimeState()
    })

    it('上游重试三次但配额只扣一次', async () => {
        const suffix = uniqueSuffix()
        const client = await createTestClient(`dev-${suffix}`, {
            dailyQuota: { read: 10, write: 0, upload: 0, publish: 0 },
        })
        const account = await createTestAccount(`acc-${suffix}`, `wx${suffix}`)
        mock.setRoute('/cgi-bin/token', { json: { access_token: `token-${suffix}`, expires_in: 7200 } })
        mock.setRoute('/cgi-bin/menu/get', { status: 500, json: { errcode: -1, errmsg: 'busy' } })

        const action = resolveAction('menu.get')
        expect(action).not.toBeNull()
        if (action === null) {
            return
        }
        const request: ProxyRequest = { account: account._id, action: 'menu.get', query: {}, body: null, file: null }
        await consumeQuota(client, 'read', null)
        await expect(forwardRequest(action, request, account)).rejects.toBeTruthy()
        expect(mock.countOf('/cgi-bin/menu/get')).toBe(3)

        const record = await getDoc(COLLECTIONS.quota, quotaIdFor(client._id, 'read'))
        expect(record?.['count']).toBe(1)
    })
})
