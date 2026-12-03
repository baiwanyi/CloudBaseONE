/**
 * IP 准入集成测试：两阶段判定、来源不可伪造、软封与硬封、白名单优先。
 * 复用约定：来源 IP 只从事件上下文的网关注入字段读取，测试用不同字段名验证探测顺序。
 * 关键约束：携带有效凭据的请求永不进入阶段二、也不计入阶段一软封计数；
 * `X-Forwarded-For` 是客户端可写头，任何情况下都不得影响判定。
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { applyTestConfig, cleanupTracked, hasTestEnv, resetRuntimeState, trackForCleanup } from './harness'
import type { HttpEvent } from '../../../cloudbase/packages/runtime/src/middleware'
import { normalizeIp } from '../../../cloudbase/packages/runtime/src/middleware'
import {
    addNameEntry,
    guardAfterAuthFailure,
    guardBeforeAuth,
    hashIp,
    listNameEntries,
    resolveClientIp,
} from '../../../cloudbase/cloudfunctions/wechat/lib/ipPolicy'
import { COLLECTIONS } from '../../../cloudbase/cloudfunctions/wechat/lib/constants'
import { setDoc } from '../../../cloudbase/cloudfunctions/wechat/lib/repository'

describe.skipIf(!hasTestEnv)('IP 两阶段闸门', () => {
    beforeEach(() => {
        applyTestConfig('http://127.0.0.1:1')
        resetRuntimeState()
    })

    afterAll(async () => {
        await cleanupTracked()
    })

    it('来源 IP 只取网关注入字段，忽略客户端可写的转发头', () => {
        const eventWithHeaderOnly: HttpEvent = {
            headers: { 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '5.6.7.8' },
            requestContext: {},
        }
        expect(resolveClientIp(eventWithHeaderOnly)).toBeNull()

        const eventWithGatewayField: HttpEvent = {
            headers: { 'x-forwarded-for': '1.2.3.4' },
            requestContext: { sourceIp: '9.9.9.9' },
        }
        expect(resolveClientIp(eventWithGatewayField)).toBe('9.9.9.9')
    })

    it('IP 规范化：去掉前导零、折叠 IPv4-mapped IPv6、统一小写', () => {
        expect(normalizeIp('001.002.003.004')).toBe('1.2.3.4')
        expect(normalizeIp('::ffff:1.2.3.4')).toBe('1.2.3.4')
        expect(normalizeIp('2001:DB8::1')).toBe('2001:db8::1')
        expect(normalizeIp('999.1.1.1')).toBeNull()
    })

    it('未携带凭据的请求超频触发软封（429）', async () => {
        const ip = '203.0.113.10'
        for (let index = 0; index < 60; index += 1) {
            await guardBeforeAuth(ip, false)
        }
        await expect(guardBeforeAuth(ip, false)).rejects.toMatchObject({ code: 'RATE_LIMITED' })
        trackForCleanup(COLLECTIONS.ipGuard, hashIp(ip))
    })

    it('携带凭据的请求不受软封计数影响', async () => {
        const ip = '203.0.113.11'
        for (let index = 0; index < 200; index += 1) {
            await guardBeforeAuth(ip, true)
        }
        await expect(guardBeforeAuth(ip, true)).resolves.toBeUndefined()
    })

    it('签名失败累计超过阈值触发硬封（403 IP_BLOCKED）', async () => {
        const ip = '203.0.113.12'
        for (let index = 0; index < 10; index += 1) {
            await guardAfterAuthFailure(ip, 'signature')
        }
        await expect(guardAfterAuthFailure(ip, 'signature')).rejects.toMatchObject({ code: 'IP_BLOCKED' })
        trackForCleanup(COLLECTIONS.ipGuard, hashIp(ip))
    })

    it('allow 白名单优先级最高：软封与硬封都不生效', async () => {
        const ip = '203.0.113.13'
        await addNameEntry(ip, 'allow', null, '运维逃生通道')
        trackForCleanup(COLLECTIONS.ipGuard, hashIp(ip))
        for (let index = 0; index < 100; index += 1) {
            await guardBeforeAuth(ip, false)
            await guardAfterAuthFailure(ip, 'signature')
        }
        await expect(guardBeforeAuth(ip, false)).resolves.toBeUndefined()
    })
})

describe.skipIf(!hasTestEnv)('IP 名单分页', () => {
    beforeEach(() => {
        applyTestConfig('http://127.0.0.1:1')
        resetRuntimeState()
    })

    afterAll(async () => {
        await cleanupTracked()
    })

    it('游标下推后能逐页取完名单', async () => {
        const suffix = Date.now()
        for (let index = 0; index < 3; index += 1) {
            const id = hashIp(`9.9.9.${index + 1}`)
            await setDoc(COLLECTIONS.ipGuard, id, {
                level: 'block',
                strikeCount: 1,
                blockedUntil: suffix + 60_000,
                reason: '分页测试',
                firstSeenAt: suffix,
                lastSeenAt: suffix - index,
                expireAt: suffix + 60_000,
            })
            trackForCleanup(COLLECTIONS.ipGuard, id)
        }

        const first = await listNameEntries('block', 1, null)
        expect(first).toHaveLength(1)
        const cursor = first[0]?.lastSeenAt
        expect(typeof cursor).toBe('number')
        const second = await listNameEntries('block', 1, cursor as number)
        expect(second).toHaveLength(1)
        expect(second[0]?.lastSeenAt).toBeLessThan(cursor as number)
    })
})
