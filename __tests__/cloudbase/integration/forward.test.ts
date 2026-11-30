/**
 * 转发层集成测试：重试边界、二进制按 Content-Type 动态判定、multipart 重建、免 token 动作。
 * 复用约定：上游由本地 mock 服务承担，断言 mock 的调用次数来验证「重试 / 不重试」。
 * 关键约束：非幂等动作只在**确定未送达**时重试一次；读超时属不确定送达，一律不重试。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { applyTestConfig, cleanupTracked, createTestAccount, hasTestEnv, resetRuntimeState, uniqueSuffix } from './harness'
import { MockWechat } from './mock-wechat'
import type { ProxyRequest } from '../../../cloudbase/cloudfunctions/wechat/types'
import { resolveAction } from '../../../cloudbase/cloudfunctions/wechat/lib/actionRegistry'
import { forwardRequest } from '../../../cloudbase/cloudfunctions/wechat/lib/forward'

describe.skipIf(!hasTestEnv)('上游调用与重试边界', () => {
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

    it('幂等动作遇到 5xx 重试至上限（3 次）', async () => {
        const suffix = uniqueSuffix()
        const account = await createTestAccount(`acc-${suffix}`, `wx${suffix}`)
        mock.setRoute('/cgi-bin/token', { json: { access_token: `token-${suffix}`, expires_in: 7200 } })
        mock.setRoute('/cgi-bin/menu/get', { status: 500, json: { errcode: -1, errmsg: 'busy' } })

        const action = resolveAction('menu.get')
        expect(action).not.toBeNull()
        if (action === null) {
            return
        }
        const request: ProxyRequest = { account: account._id, action: 'menu.get', query: {}, body: null, file: null }
        await expect(forwardRequest(action, request, account)).rejects.toMatchObject({ errcode: -1 })
        expect(mock.countOf('/cgi-bin/menu/get')).toBe(3)
    })

    it('非幂等动作读超时不重试（不确定送达）', async () => {
        const suffix = uniqueSuffix()
        const account = await createTestAccount(`acc-${suffix}`, `wx${suffix}`)
        mock.setRoute('/cgi-bin/token', { json: { access_token: `token-${suffix}`, expires_in: 7200 } })
        mock.setRoute('/cgi-bin/draft/add', { hang: true })

        const action = resolveAction('draft.add')
        expect(action).not.toBeNull()
        if (action === null) {
            return
        }
        const request: ProxyRequest = {
            account: account._id,
            action: 'draft.add',
            query: {},
            body: { articles: [] },
            file: null,
        }
        await expect(forwardRequest(action, request, account)).rejects.toBeTruthy()
        expect(mock.countOf('/cgi-bin/draft/add')).toBe(1)
    })

    it('上游返回时间超时后按 Content-Type 判定为二进制', async () => {
        const suffix = uniqueSuffix()
        const account = await createTestAccount(`acc-${suffix}`, `wx${suffix}`)
        mock.setRoute('/cgi-bin/token', { json: { access_token: `token-${suffix}`, expires_in: 7200 } })
        mock.setRoute('/cgi-bin/showqrcode', { binary: Buffer.from([0xff, 0xd8, 0xff, 0x01]), contentType: 'image/jpeg' })

        const action = resolveAction('showqrcode')
        expect(action).not.toBeNull()
        if (action === null) {
            return
        }
        const request: ProxyRequest = { account: account._id, action: 'showqrcode', query: { ticket: 'T' }, body: null, file: null }
        const outcome = await forwardRequest(action, request, account)
        expect(outcome.result.binaryBase64).not.toBeNull()
        expect(outcome.result.contentType).toContain('image/jpeg')
    })

    it('showqrcode 免 token：上游 URL 不带 access_token', async () => {
        const suffix = uniqueSuffix()
        const account = await createTestAccount(`acc-${suffix}`, `wx${suffix}`)
        mock.setRoute('/cgi-bin/showqrcode', { binary: Buffer.from([0x47, 0x49, 0x46, 0x38]), contentType: 'image/gif' })

        const action = resolveAction('showqrcode')
        expect(action).not.toBeNull()
        if (action === null) {
            return
        }
        const request: ProxyRequest = { account: account._id, action: 'showqrcode', query: { ticket: 'TICKET' }, body: null, file: null }
        await forwardRequest(action, request, account)
        expect(mock.countOf('/cgi-bin/token')).toBe(0)
        expect(mock.callRecords()[0]?.path).toBe('/cgi-bin/showqrcode')
    })

    it('multipart 上传字段名固定为 media', async () => {
        const suffix = uniqueSuffix()
        const account = await createTestAccount(`acc-${suffix}`, `wx${suffix}`)
        mock.setRoute('/cgi-bin/token', { json: { access_token: `token-${suffix}`, expires_in: 7200 } })
        mock.setRoute('/cgi-bin/material/add_material', { json: { media_id: 'MEDIA', url: 'https://example.test/x.png' } })

        const action = resolveAction('material.add_material')
        expect(action).not.toBeNull()
        if (action === null) {
            return
        }
        const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 0x41)])
        const request: ProxyRequest = {
            account: account._id,
            action: 'material.add_material',
            query: { type: 'image' },
            body: null,
            file: { name: 'cover.png', mime: 'image/png', dataBase64: png.toString('base64') },
        }
        const outcome = await forwardRequest(action, request, account)
        expect(outcome.result.data?.['media_id']).toBe('MEDIA')
        const call = mock.callRecords().find((item) => item.path === '/cgi-bin/material/add_material')
        expect(call?.contentType).toContain('multipart/form-data')
        expect(call?.body).toContain('name="media"')
    })
})
