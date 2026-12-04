/**
 * 微信公众号域包单元测试：能力白名单、客户端请求构造、XML 解析、加解密、回复与规则匹配。
 * 复用约定：客户端通过注入 fetch 断言请求形状，不访问真实微信接口；
 * 加解密用固定 key 与固定时间戳做往返验证，结果可复现。
 * 关键约束：未登记能力与非法路径必须拒绝；上游 errcode 必须归一为 WechatApiError；
 * XML 解析必须拒绝 DOCTYPE；回复超限必须抛错而非截断。
 */
import { describe, expect, it } from 'vitest'
import {
    buildReplyXml,
    createWechatClient,
    decryptMessage,
    encryptMessage,
    getCapability,
    isSameSignature,
    isTokenFresh,
    listCapabilityNames,
    matchReplyRule,
    type InboundMessage,
    nextExpiresAt,
    parseXml,
    refreshBackoffMs,
    type ReplyRule,
    verifyMsgSignature,
    WechatApiError,
} from '../../packages/wechat-mp/src'

/** 构造返回 JSON 的 fetch 桩 */
function jsonFetch(payload: unknown, status = 200): (input: string, init?: RequestInit) => Promise<Response> {
    return async (): Promise<Response> => new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })
}

/** 构造入站消息样本 */
function inbound(content: string): InboundMessage {
    return {
        toUser: 'gh_account',
        fromUser: 'openid_user',
        createTime: 1_700_000_000,
        msgType: 'text',
        content,
        msgId: '1001',
        event: null,
        eventKey: null,
        raw: {},
    }
}

/** 构造关键字规则样本 */
function rule(id: string, matchType: ReplyRule['matchType'], keyword: string, priority = 10): ReplyRule {
    return {
        id,
        account: 'main',
        matchType,
        keyword,
        reply: { type: 'text', content: keyword },
        priority,
        enabled: true,
    }
}

describe('能力白名单', () => {
    it('已登记能力返回固定路径，未登记与路径穿越一律拒绝', () => {
        expect(getCapability('menu.create')).toMatchObject({
            method: 'POST',
            path: '/cgi-bin/menu/create',
            requiresToken: true,
        })
        expect(getCapability('../../../etc/passwd')).toBeNull()
        expect(getCapability('https://evil.example.com/steal')).toBeNull()
        expect(listCapabilityNames()).toContain('publish.submit')
    })
})

describe('微信客户端', () => {
    it('查询类能力把参数与 token 拼进 URL', async () => {
        let captured = ''
        const client = createWechatClient({
            baseUrl: 'https://api.weixin.qq.com/',
            timeoutMs: 1_000,
            fetchImpl: async (input): Promise<Response> => {
                captured = input
                return new Response(JSON.stringify({ errcode: 0 }), { headers: { 'Content-Type': 'application/json' } })
            },
        })

        await client.call({ capability: 'user.info', accessToken: 'TK', params: { openid: 'o1', lang: 'zh_CN' } })

        expect(captured).toBe('https://api.weixin.qq.com/cgi-bin/user/info?openid=o1&lang=zh_CN&access_token=TK')
    })

    it('JSON 能力把参数作为请求体并注入 token', async () => {
        let body = ''
        let contentType = ''
        const client = createWechatClient({
            baseUrl: 'https://api.weixin.qq.com',
            timeoutMs: 1_000,
            fetchImpl: async (_input, init): Promise<Response> => {
                body = typeof init?.body === 'string' ? init.body : ''
                contentType = new Headers(init?.headers).get('content-type') ?? ''
                return new Response(JSON.stringify({ errcode: 0, menu: {} }), { headers: { 'Content-Type': 'application/json' } })
            },
        })

        await client.call({ capability: 'menu.create', accessToken: 'TK', params: { button: [] } })

        expect(JSON.parse(body)).toEqual({ button: [] })
        expect(contentType).toContain('application/json')
    })

    it('上游 errcode 非 0 归一为 WechatApiError 并保留错误码', async () => {
        const client = createWechatClient({
            baseUrl: 'https://api.weixin.qq.com',
            timeoutMs: 1_000,
            fetchImpl: jsonFetch({ errcode: 48001, errmsg: 'api unauthorized' }),
        })

        await expect(client.call({ capability: 'menu.get', accessToken: 'TK' })).rejects.toMatchObject({
            name: 'WechatApiError',
            errcode: 48001,
            kind: 'permission',
            retryable: false,
        })
    })

    it('缺少 token 的能力调用在请求前即被拒绝', async () => {
        const client = createWechatClient({ baseUrl: 'https://api.weixin.qq.com', timeoutMs: 1_000, fetchImpl: jsonFetch({}) })

        await expect(client.call({ capability: 'menu.get' })).rejects.toBeInstanceOf(WechatApiError)
    })

    it('二进制能力原样返回字节', async () => {
        const client = createWechatClient({
            baseUrl: 'https://api.weixin.qq.com',
            timeoutMs: 1_000,
            fetchImpl: async (): Promise<Response> => new Response(new Uint8Array([1, 2, 3]), {
                headers: { 'Content-Type': 'image/png' },
            }),
        })

        const result = await client.call({ capability: 'qrcode.show', params: { ticket: 't' } })

        expect(result.raw).toEqual(new Uint8Array([1, 2, 3]))
        expect(result.payload).toBeNull()
    })

    it('multipart 能力把 type 等标量参数拼进 URL', async () => {
        let captured = ''
        const client = createWechatClient({
            baseUrl: 'https://api.weixin.qq.com',
            timeoutMs: 1_000,
            fetchImpl: async (input): Promise<Response> => {
                captured = input
                return new Response(JSON.stringify({ errcode: 0 }), { headers: { 'Content-Type': 'application/json' } })
            },
        })

        await client.call({
            capability: 'media.uploadTemp',
            accessToken: 'TK',
            params: { type: 'image' },
            upload: { field: 'media', filename: 'a.png', contentType: 'image/png', data: new Uint8Array([1]) },
        })

        expect(captured).toContain('type=image')
        expect(captured).toContain('access_token=TK')
    })

    it('请求禁止跟随重定向', async () => {
        let redirect: RequestInit['redirect']
        const client = createWechatClient({
            baseUrl: 'https://api.weixin.qq.com',
            timeoutMs: 1_000,
            fetchImpl: async (_input, init): Promise<Response> => {
                redirect = init?.redirect
                return new Response(JSON.stringify({ errcode: 0 }), { headers: { 'Content-Type': 'application/json' } })
            },
        })

        await client.call({ capability: 'menu.get', accessToken: 'TK' })

        expect(redirect).toBe('error')
    })

    it('构造期拒绝非法超时与域名', () => {
        expect(() => createWechatClient({ baseUrl: 'https://api.weixin.qq.com', timeoutMs: 0 })).toThrow(WechatApiError)
        expect(() => createWechatClient({ baseUrl: 'not-a-url', timeoutMs: 1_000 })).toThrow(WechatApiError)
    })
})

describe('受限 XML', () => {
    it('解析 CDATA、普通实体与数值字段', () => {
        const parsed = parseXml('<xml><ToUserName><![CDATA[gh_account]]></ToUserName><CreateTime>1700000000</CreateTime><Content>a &amp; b</Content></xml>')

        expect(parsed['ToUserName']).toBe('gh_account')
        expect(parsed['CreateTime']).toBe('1700000000')
        expect(parsed['Content']).toBe('a & b')
    })

    it('拒绝 DOCTYPE 与实体声明', () => {
        expect(() => parseXml('<!DOCTYPE xml><xml></xml>')).toThrow(WechatApiError)
        expect(() => parseXml('<!ENTITY xxe SYSTEM "file:///etc/passwd"><xml></xml>')).toThrow(WechatApiError)
    })

    it('缺少根元素或子元素未闭合时报输入错误', () => {
        expect(() => parseXml('<xml><A>1</xml>')).toThrow(WechatApiError)
        expect(() => parseXml('not xml')).toThrow(WechatApiError)
    })

    it('CDATA 内含闭合标签时仍完整解析', () => {
        const parsed = parseXml('<xml><Content><![CDATA[</xml> 与 </Content>]]></Content><MsgType><![CDATA[text]]></MsgType></xml>')

        expect(parsed['Content']).toBe('</xml> 与 </Content>')
        expect(parsed['MsgType']).toBe('text')
    })

    it('带属性的标签被拒绝', () => {
        expect(() => parseXml('<xml><ToUserName x=">">openid</ToUserName></xml>')).toThrow(WechatApiError)
    })

    it('C1 控制字符实体被丢弃', () => {
        expect(parseXml('<xml><Content>a&#x7f;b&#x9f;c</Content></xml>')['Content']).toBe('abc')
    })
})

describe('消息加解密', () => {
    const config = { token: 'test-token', encodingAesKey: 'A'.repeat(43), appid: 'wx1234567890abcdef' }
    const plain = '<xml><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[你好]]></Content></xml>'

    it('加密后可解回原文并通过签名校验', () => {
        const encrypted = encryptMessage(config, plain, '1700000000', 'nonce-1')

        expect(decryptMessage(config, encrypted.encrypt)).toBe(plain)
        expect(verifyMsgSignature(config, encrypted.msgSignature, '1700000000', 'nonce-1', encrypted.encrypt)).toBe(true)
    })

    it('appid 不匹配时拒绝解密', () => {
        const encrypted = encryptMessage(config, plain, '1700000000', 'nonce-1')

        expect(() => decryptMessage({ ...config, appid: 'wx0000000000000000' }, encrypted.encrypt)).toThrow(WechatApiError)
    })

    it('签名比较大小写不敏感且长度不同直接判否', () => {
        expect(isSameSignature('ABCDEF', 'abcdef')).toBe(true)
        expect(isSameSignature('ABCDEF', 'abcde')).toBe(false)
    })

    it('超长密文在解密前被拒绝', () => {
        expect(() => decryptMessage(config, 'A'.repeat(262_145))).toThrow(WechatApiError)
    })
})

describe('被动回复', () => {
    it('文本回复对调收发双方并包裹 CDATA', () => {
        const xml = buildReplyXml(inbound('hi'), { type: 'text', content: '你好' }, 1_700_000_000)

        expect(xml).toContain('<ToUserName><![CDATA[openid_user]]></ToUserName>')
        expect(xml).toContain('<FromUserName><![CDATA[gh_account]]></FromUserName>')
        expect(xml).toContain('<CreateTime>1700000000</CreateTime>')
        expect(xml).toContain('<Content><![CDATA[你好]]></Content>')
    })

    it('文本超过 2048 字节与图文超过 10 条都拒绝渲染', () => {
        expect(() => buildReplyXml(inbound('hi'), { type: 'text', content: 'x'.repeat(2_049) })).toThrow(WechatApiError)
        expect(() => buildReplyXml(inbound('hi'), {
            type: 'news',
            articles: Array.from({ length: 11 }, (_, index) => ({ title: `t${index}`, url: 'https://example.com' })),
        })).toThrow(WechatApiError)
    })

    it('超长标题与链接被拒绝', () => {
        expect(() => buildReplyXml(inbound('hi'), {
            type: 'news',
            articles: [{ title: 'x'.repeat(257), url: 'https://example.com' }],
        })).toThrow(WechatApiError)
        expect(() => buildReplyXml(inbound('hi'), {
            type: 'music',
            musicUrl: 'x'.repeat(2_049),
        })).toThrow(WechatApiError)
    })

    it('转人工客服回复输出 TransInfo', () => {
        const xml = buildReplyXml(inbound('hi'), { type: 'transfer_customer_service' }, 1_700_000_000)

        expect(xml).toContain('<MsgType><![CDATA[transfer_customer_service]]></MsgType>')
        expect(xml).toContain('<TransInfo><KCustomerService>1</KCustomerService></TransInfo>')
    })

    it('非法回复时间被拒绝', () => {
        expect(() => buildReplyXml(inbound('hi'), { type: 'text', content: 'ok' }, Number.NaN)).toThrow(WechatApiError)
        expect(() => buildReplyXml(inbound('hi'), { type: 'text', content: 'ok' }, 0)).toThrow(WechatApiError)
    })
})

describe('关键字规则匹配', () => {
    it('精确优先于前缀与包含', () => {
        const rules = [rule('contains', 'contains', '帮助'), rule('prefix', 'prefix', '帮助'), rule('exact', 'exact', '帮助')]

        expect(matchReplyRule(rules, '帮助')?.id).toBe('exact')
    })

    it('前缀取最长关键词，包含回退且忽略停用规则', () => {
        const rules = [
            rule('short', 'prefix', '帮'),
            rule('long', 'prefix', '帮助中心'),
            { ...rule('disabled', 'prefix', '帮助中心入口', 1), enabled: false },
        ]

        expect(matchReplyRule(rules, '帮助中心在哪')?.id).toBe('long')
        expect(matchReplyRule([rule('c', 'contains', '帮助')], '需要帮助')?.id).toBe('c')
        expect(matchReplyRule([], '帮助')).toBeNull()
    })
})

describe('令牌策略', () => {
    it('按提前 5 分钟窗口判定新鲜度', () => {
        expect(isTokenFresh(1_000 + 300_001, 1_000)).toBe(true)
        expect(isTokenFresh(1_000 + 300_000, 1_000)).toBe(false)
    })

    it('到期时间与退避都按上限归一', () => {
        expect(nextExpiresAt(7_200, 0)).toBe(6_900_000)
        expect(refreshBackoffMs(0)).toBe(1_000)
        expect(refreshBackoffMs(20)).toBe(60_000)
    })
})
