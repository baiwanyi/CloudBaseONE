/**
 * 小程序业务方法单元测试：内容安全、订阅消息、小程序码与客服消息的入参校验、
 * 字段白名单组装、令牌注入与响应收窄。
 * 复用约定：客户端与令牌管理器用桩注入，记录 capability 与 params，不访问真实微信接口；
 * 断言非法入参在取令牌前被拒绝，不触发任何上游调用。
 * 关键约束：参数只按白名单组装；响应缺少必需字段必须抛 WECHAT_RESPONSE_INVALID；
 * 小程序码必须返回非空二进制；错误消息不得包含原始载荷。
 */
import { describe, expect, it } from 'vitest'
import {
    createMiniWechatApi,
    WechatApiError,
    type AccessTokenManager,
    type MiniWechatCallOptions,
    type MiniWechatCallResult,
    type MiniWechatClient,
} from '../../packages/wechat-mini/src'

/** 构造可编程客户端桩：记录调用并返回预设响应 */
function createClientStub(
    responder: (options: MiniWechatCallOptions) => MiniWechatCallResult,
): { readonly client: MiniWechatClient; readonly calls: MiniWechatCallOptions[] } {
    const calls: MiniWechatCallOptions[] = []
    return {
        calls,
        client: {
            call: async (options): Promise<MiniWechatCallResult> => {
                calls.push(options)
                return responder(options)
            },
        },
    }
}

/** 构造令牌管理器桩：记录取令牌调用次数并返回固定 token */
function createTokenStub(): { readonly tokens: AccessTokenManager; readonly calls: number[] } {
    const calls: number[] = []
    const tokens: AccessTokenManager = {
        get: async (): Promise<string> => {
            calls.push(1)
            return 'TK'
        },
        readState: async () => ({ expiresAt: 0, stale: true, failCount: 0, hasToken: true }),
        invalidate: async (): Promise<void> => undefined,
    }
    return { tokens, calls }
}

/** 构造业务方法测试环境 */
function createApiFixture(responder: (options: MiniWechatCallOptions) => MiniWechatCallResult): {
    readonly api: ReturnType<typeof createMiniWechatApi>
    readonly calls: MiniWechatCallOptions[]
    readonly tokenCalls: number[]
} {
    const clientStub = createClientStub(responder)
    const tokenStub = createTokenStub()
    return {
        api: createMiniWechatApi({ client: clientStub.client, tokens: tokenStub.tokens }),
        calls: clientStub.calls,
        tokenCalls: tokenStub.calls,
    }
}

/** 断言异步调用以指定错误码的 WechatApiError 拒绝 */
async function expectWechatError(handler: () => Promise<unknown>, code: string): Promise<void> {
    try {
        await handler()
    } catch (error) {
        if (WechatApiError.is(error)) {
            expect(error.code).toBe(code)
            return
        }
        throw error
    }
    throw new Error(`预期抛出 WechatApiError(${code})，实际未抛出`)
}

describe('msgSecCheck', () => {
    it('按白名单组装请求并收窄检测结果', async () => {
        const { api, calls, tokenCalls } = createApiFixture(() => ({
            payload: {
                errcode: 0,
                trace_id: 'trace-1',
                result: { suggest: 'risky', label: 20001 },
                detail: [{ strategy: 'content_model', suggest: 'risky' }],
            },
            raw: null,
            contentType: 'application/json',
        }))

        const result = await api.msgSecCheck({
            content: '测试文本',
            openid: 'openid-1',
            scene: 2,
            title: '标题',
        })

        expect(result).toEqual({ suggest: 'risky', label: 20001, traceId: 'trace-1' })
        expect(calls).toHaveLength(1)
        expect(tokenCalls).toHaveLength(1)
        expect(calls[0]?.capability).toBe('security.msgSecCheck')
        expect(calls[0]?.accessToken).toBe('TK')
        expect(calls[0]?.params).toEqual({ content: '测试文本', version: 2, scene: 2, openid: 'openid-1', title: '标题' })
    })

    it('非法入参在取令牌前被拒绝且不调用上游', async () => {
        const { api, calls, tokenCalls } = createApiFixture(() => ({
            payload: { errcode: 0 },
            raw: null,
            contentType: 'application/json',
        }))

        await expectWechatError(() => api.msgSecCheck({ content: '   ', openid: 'o', scene: 1 }), 'WECHAT_INPUT_INVALID')
        await expectWechatError(() => api.msgSecCheck({ content: 'x'.repeat(2501), openid: 'o', scene: 1 }), 'WECHAT_INPUT_INVALID')
        await expectWechatError(() => api.msgSecCheck({ content: 'x', openid: '', scene: 1 }), 'WECHAT_INPUT_INVALID')
        await expectWechatError(() => api.msgSecCheck({ content: 'x', openid: 'o', scene: 5 as 1 }), 'WECHAT_INPUT_INVALID')

        expect(calls).toHaveLength(0)
        expect(tokenCalls).toHaveLength(0)
    })

    it('响应缺少 result 或建议不合法抛 WECHAT_RESPONSE_INVALID', async () => {
        const missing = createApiFixture(() => ({
            payload: { errcode: 0, trace_id: 'trace-1' },
            raw: null,
            contentType: 'application/json',
        }))
        await expectWechatError(
            () => missing.api.msgSecCheck({ content: 'x', openid: 'o', scene: 1 }),
            'WECHAT_RESPONSE_INVALID',
        )

        const invalidSuggest = createApiFixture(() => ({
            payload: { errcode: 0, trace_id: 'trace-1', result: { suggest: 'unknown', label: 100 } },
            raw: null,
            contentType: 'application/json',
        }))
        await expectWechatError(
            () => invalidSuggest.api.msgSecCheck({ content: 'x', openid: 'o', scene: 1 }),
            'WECHAT_RESPONSE_INVALID',
        )
    })
})

describe('mediaCheckAsync', () => {
    it('转换字段名并返回 traceId', async () => {
        const { api, calls } = createApiFixture(() => ({
            payload: { errcode: 0, trace_id: 'trace-media' },
            raw: null,
            contentType: 'application/json',
        }))

        const result = await api.mediaCheckAsync({
            mediaUrl: 'https://example.com/a.jpg',
            mediaType: 1,
            openid: 'openid-1',
            scene: 4,
        })

        expect(result).toEqual({ traceId: 'trace-media' })
        expect(calls[0]?.capability).toBe('security.mediaCheckAsync')
        expect(calls[0]?.params).toEqual({
            media_url: 'https://example.com/a.jpg',
            media_type: 1,
            version: 2,
            openid: 'openid-1',
            scene: 4,
        })
    })

    it('非法媒体地址、媒体类型与场景被拒绝', async () => {
        const { api, calls } = createApiFixture(() => ({
            payload: { errcode: 0 },
            raw: null,
            contentType: 'application/json',
        }))

        await expectWechatError(
            () => api.mediaCheckAsync({ mediaUrl: 'ftp://example.com/a.jpg', mediaType: 1, openid: 'o', scene: 1 }),
            'WECHAT_INPUT_INVALID',
        )
        await expectWechatError(
            () => api.mediaCheckAsync({ mediaUrl: 'https://example.com/a.jpg', mediaType: 3 as 1, openid: 'o', scene: 1 }),
            'WECHAT_INPUT_INVALID',
        )
        await expectWechatError(
            () => api.mediaCheckAsync({ mediaUrl: 'https://example.com/a.jpg', mediaType: 1, openid: 'o', scene: 0 as 1 }),
            'WECHAT_INPUT_INVALID',
        )
        expect(calls).toHaveLength(0)
    })

    it('响应缺少 trace_id 抛 WECHAT_RESPONSE_INVALID', async () => {
        const { api } = createApiFixture(() => ({
            payload: { errcode: 0 },
            raw: null,
            contentType: 'application/json',
        }))

        await expectWechatError(
            () => api.mediaCheckAsync({ mediaUrl: 'https://example.com/a.jpg', mediaType: 1, openid: 'o', scene: 1 }),
            'WECHAT_RESPONSE_INVALID',
        )
    })
})

describe('sendSubscribeMessage', () => {
    it('组装订阅消息请求并返回成功', async () => {
        const { api, calls } = createApiFixture(() => ({
            payload: { errcode: 0, errmsg: 'ok' },
            raw: null,
            contentType: 'application/json',
        }))

        const result = await api.sendSubscribeMessage({
            openid: 'openid-1',
            templateId: 'tpl-1',
            page: 'pages/task/detail?id=1',
            state: 'formal',
            lang: 'zh_CN',
            data: { thing1: { value: '数学作业' }, time2: { value: '2026-12-17' } },
        })

        expect(result).toBeUndefined()
        expect(calls[0]?.capability).toBe('message.subscribe.send')
        expect(calls[0]?.params).toEqual({
            touser: 'openid-1',
            template_id: 'tpl-1',
            data: { thing1: { value: '数学作业' }, time2: { value: '2026-12-17' } },
            page: 'pages/task/detail?id=1',
            miniprogram_state: 'formal',
            lang: 'zh_CN',
        })
    })

    it('空数据、非法枚举与前导斜杠页面被拒绝', async () => {
        const { api, calls } = createApiFixture(() => ({
            payload: { errcode: 0 },
            raw: null,
            contentType: 'application/json',
        }))

        await expectWechatError(
            () => api.sendSubscribeMessage({ openid: 'o', templateId: 't', data: {} }),
            'WECHAT_INPUT_INVALID',
        )
        await expectWechatError(
            () => api.sendSubscribeMessage({ openid: 'o', templateId: 't', data: { a: { value: '1' } }, page: '/pages/index' }),
            'WECHAT_INPUT_INVALID',
        )
        await expectWechatError(
            () => api.sendSubscribeMessage({
                openid: 'o',
                templateId: 't',
                data: { a: { value: '1' } },
                state: 'release' as 'formal',
            }),
            'WECHAT_INPUT_INVALID',
        )
        await expectWechatError(
            () => api.sendSubscribeMessage({
                openid: 'o',
                templateId: 't',
                data: { a: { value: '1' } },
                lang: 'fr' as 'zh_CN',
            }),
            'WECHAT_INPUT_INVALID',
        )
        expect(calls).toHaveLength(0)
    })
})

describe('getUnlimitedQrcode', () => {
    it('参数校验通过后返回二进制图片与 Content-Type', async () => {
        const { api, calls } = createApiFixture(() => ({
            payload: null,
            raw: new Uint8Array([1, 2, 3]),
            contentType: 'image/png',
        }))

        const result = await api.getUnlimitedQrcode({
            scene: 'bind:child-1',
            page: 'pages/bind/index',
            envVersion: 'release',
            width: 430,
            lineColor: { r: 0, g: 0, b: 0 },
            checkPath: true,
        })

        expect(Array.from(result.image)).toEqual([1, 2, 3])
        expect(result.contentType).toBe('image/png')
        expect(calls[0]?.capability).toBe('wxacode.getUnlimited')
        expect(calls[0]?.params).toEqual({
            scene: 'bind:child-1',
            page: 'pages/bind/index',
            env_version: 'release',
            width: 430,
            line_color: { r: 0, g: 0, b: 0 },
            check_path: true,
        })
    })

    it('非法 scene、page、版本、宽度与颜色被拒绝', async () => {
        const { api, calls } = createApiFixture(() => ({
            payload: null,
            raw: new Uint8Array([1]),
            contentType: 'image/png',
        }))

        await expectWechatError(() => api.getUnlimitedQrcode({ scene: '' }), 'WECHAT_INPUT_INVALID')
        await expectWechatError(() => api.getUnlimitedQrcode({ scene: 'x'.repeat(33) }), 'WECHAT_INPUT_INVALID')
        await expectWechatError(() => api.getUnlimitedQrcode({ scene: 'a', page: '/pages/index' }), 'WECHAT_INPUT_INVALID')
        await expectWechatError(() => api.getUnlimitedQrcode({ scene: 'a', envVersion: 'developer' as 'release' }), 'WECHAT_INPUT_INVALID')
        await expectWechatError(() => api.getUnlimitedQrcode({ scene: 'a', width: 279 }), 'WECHAT_INPUT_INVALID')
        await expectWechatError(() => api.getUnlimitedQrcode({ scene: 'a', width: 1281 }), 'WECHAT_INPUT_INVALID')
        await expectWechatError(
            () => api.getUnlimitedQrcode({ scene: 'a', lineColor: { r: 256, g: 0, b: 0 } }),
            'WECHAT_INPUT_INVALID',
        )
        expect(calls).toHaveLength(0)
    })

    it('二进制响应为空或缺少 Content-Type 时抛 WECHAT_RESPONSE_INVALID', async () => {
        const empty = createApiFixture(() => ({ payload: null, raw: new Uint8Array([]), contentType: 'image/png' }))
        await expectWechatError(() => empty.api.getUnlimitedQrcode({ scene: 'a' }), 'WECHAT_RESPONSE_INVALID')

        const missingType = createApiFixture(() => ({ payload: null, raw: new Uint8Array([1]), contentType: null }))
        await expectWechatError(() => missingType.api.getUnlimitedQrcode({ scene: 'a' }), 'WECHAT_RESPONSE_INVALID')
    })
})

describe('sendCustomMessage', () => {
    it('文本消息与小程序卡片按官方字段组装', async () => {
        const { api, calls } = createApiFixture(() => ({
            payload: { errcode: 0 },
            raw: null,
            contentType: 'application/json',
        }))

        await api.sendCustomMessage({ type: 'text', openid: 'openid-1', content: '报告已生成' })
        await api.sendCustomMessage({
            type: 'miniprogrampage',
            openid: 'openid-1',
            title: '学习报告',
            pagepath: 'pages/report/index?id=1',
            thumbMediaId: 'media-1',
        })

        expect(calls.map((call) => call.capability)).toEqual(['message.custom.send', 'message.custom.send'])
        expect(calls[0]?.params).toEqual({
            touser: 'openid-1',
            msgtype: 'text',
            text: { content: '报告已生成' },
        })
        expect(calls[1]?.params).toEqual({
            touser: 'openid-1',
            msgtype: 'miniprogrampage',
            miniprogrampage: {
                title: '学习报告',
                pagepath: 'pages/report/index?id=1',
                thumb_media_id: 'media-1',
            },
        })
    })

    it('空内容与非法消息类型被拒绝且不调用上游', async () => {
        const { api, calls } = createApiFixture(() => ({
            payload: { errcode: 0 },
            raw: null,
            contentType: 'application/json',
        }))

        await expectWechatError(
            () => api.sendCustomMessage({ type: 'text', openid: 'o', content: '  ' }),
            'WECHAT_INPUT_INVALID',
        )
        await expectWechatError(
            () => api.sendCustomMessage({ type: 'miniprogrampage', openid: 'o', title: 't', pagepath: '', thumbMediaId: 'm' }),
            'WECHAT_INPUT_INVALID',
        )
        await expectWechatError(
            () => api.sendCustomMessage({ type: 'video' as 'text', openid: 'o', content: 'x' }),
            'WECHAT_INPUT_INVALID',
        )
        expect(calls).toHaveLength(0)
    })
})
