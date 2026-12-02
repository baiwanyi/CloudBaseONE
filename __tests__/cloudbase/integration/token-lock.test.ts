/**
 * 抢刷新权集成测试：双实例并发、刷新权时效接管、两种换取模式。
 * 复用约定：用两次独立模块导入模拟「互不共享内存的两个实例」，共用同一个测试数据库，
 * 从而验证 CAS 抢权在真实驱动上的行为。
 * 关键约束：断言的是**上游 Token 端点被调用的次数**——只有先抢到刷新权才允许调微信，
 * 次数为 1 就证明互斥生效。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyTestConfig, cleanupTracked, createTestAccount, hasTestEnv, resetRuntimeState, uniqueSuffix } from './harness'
import { MockWechat } from './mock-wechat'
import { COLLECTIONS } from '../../../cloudbase/cloudfunctions/wechat/lib/constants'
import { setDoc } from '../../../cloudbase/cloudfunctions/wechat/lib/repository'

describe.skipIf(!hasTestEnv)('access_token 抢刷新权', () => {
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

    it('双实例并发刷新时上游 Token 端点只被调用 1 次', async () => {
        const suffix = uniqueSuffix()
        const account = await createTestAccount(`acc-${suffix}`, `wx${suffix}`)
        mock.setRoute('/cgi-bin/token', { json: { access_token: `token-${suffix}`, expires_in: 7200 } })

        vi.resetModules()
        const first = await import('../../../cloudbase/cloudfunctions/wechat/lib/accessToken')
        vi.resetModules()
        const second = await import('../../../cloudbase/cloudfunctions/wechat/lib/accessToken')

        const [left, right] = await Promise.all([first.getToken(account), second.getToken(account)])
        expect(left).toBe(`token-${suffix}`)
        expect(right).toBe(`token-${suffix}`)
        expect(mock.countOf('/cgi-bin/token')).toBe(1)
    })

    it('刷新权持有者中途消失后，另一实例可重新抢权', async () => {
        const suffix = uniqueSuffix()
        const account = await createTestAccount(`acc-${suffix}`, `wx${suffix}`)
        const appId = account.appid
        mock.setRoute('/cgi-bin/token', { json: { access_token: `token-${suffix}`, expires_in: 7200 } })
        // 预置一条「刷新权已被占且已超时」的记录：模拟持有者进程被杀
        await setDoc(COLLECTIONS.tokens, appId, {
            accessToken: '',
            expiresAt: 0,
            version: 3,
            refreshTokenAt: Date.now() - 5000,
            refreshedBy: 'dead-instance',
            updatedAt: Date.now(),
        })

        const tokenModule = await import('../../../cloudbase/cloudfunctions/wechat/lib/accessToken')
        const accessToken = await tokenModule.getToken(account)
        expect(accessToken).toBe(`token-${suffix}`)
        expect(mock.countOf('/cgi-bin/token')).toBe(1)
    })

    it('stable 模式调用 /cgi-bin/stable_token 且 body 带 force_refresh=false', async () => {
        const suffix = uniqueSuffix()
        const account = await createTestAccount(`acc-${suffix}`, `wx${suffix}`)
        process.env['WECHAT_TOKEN_MODE'] = 'stable'
        mock.setRoute('/cgi-bin/stable_token', { json: { access_token: `stable-${suffix}`, expires_in: 7200 } })

        // 前两个用例的 vi.resetModules() 让 token 模块持有独立的 config 实例，
        // harness 的 resetConfigCache 清不到它；这里重置模块，确保读到刚改的 stable 模式
        vi.resetModules()
        const tokenModule = await import('../../../cloudbase/cloudfunctions/wechat/lib/accessToken')
        const accessToken = await tokenModule.getToken(account)
        expect(accessToken).toBe(`stable-${suffix}`)
        const record = mock.callRecords().filter((call) => call.path === '/cgi-bin/stable_token')
        expect(record).toHaveLength(1)
        expect(record[0]?.body).toContain('"force_refresh":false')
    })
})
