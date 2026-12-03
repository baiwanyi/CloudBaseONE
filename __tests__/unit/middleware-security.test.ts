/**
 * 中间件安全能力单元测试：CORS、体积双判、日志脱敏、窗口计数、TTL 缓存、
 * 认证头解析、方法校验与副作用安全执行。
 * 复用约定：直接调用 middleware 导出的纯函数与守卫工厂，不依赖数据库与网络；
 * 断言逐项独立，覆盖命中、未命中、畸形输入与边界值。
 * 关键约束：白名单含 `*` 必须整项拒绝；体积守卫必须在 Content-Length 与实际字节两处都拦截；
 * 窗口计数与 TTL 缓存必须按时间重置并受容量上限约束，脱敏必须剔除控制字符。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    assertMethodAllowed,
    createBodySizeGuard,
    createIpGuardHttpGuard,
    createTtlCache,
    createWindowCounter,
    extractBearerToken,
    HttpInputError,
    readUserAgent,
    resolveCorsHeaders,
    runSideEffectDetached,
    runSideEffectSafely,
    sanitizeText,
    type CloudFunctionRequest,
} from '../../packages/runtime/src/middleware'

/** 构造守卫所需的完整请求快照：体积守卫只读取 headers 与 bodyBytes，其余取合法占位值 */
function fakeRequest(contentLength: string | undefined, bodyBytes: number): CloudFunctionRequest {
    const headers: Record<string, string> = {}
    if (contentLength !== undefined) {
        headers['content-length'] = contentLength
    }
    return {
        event: {},
        requestId: 'test',
        startedAt: 0,
        method: 'POST',
        rawPath: '/v1/invoke',
        path: '/v1/invoke',
        headers,
        query: {},
        rawBody: '',
        bodyBytes,
        bodyDigest: '',
        clientIp: null,
    }
}

describe('IP 入口守卫工厂', () => {
    it('从作用域取来源 IP，并按注入的凭据判定调用闸门', async () => {
        const guardBeforeAuth = vi.fn().mockResolvedValue(undefined)
        const hasCredential = vi.fn().mockReturnValue(true)
        const noop = vi.fn()
        const stubGuard = {
            hashIp: vi.fn(),
            isAllowListed: vi.fn(),
            guardBeforeAuth,
            guardAfterAuthFailure: vi.fn(),
            addNameEntry: vi.fn(),
            removeNameEntry: vi.fn(),
            listNameEntries: vi.fn(),
            invalidateNameCache: noop,
            reset: noop,
        }
        const scope: {
            readonly requestId: string
            readonly startedAt: number
            readonly clientIp: string | null
            readonly bodyBytes: number
            readonly bodyDigest: string
        } = {
            requestId: 'test',
            startedAt: 0,
            clientIp: '9.9.9.9',
            bodyBytes: 0,
            bodyDigest: '',
        }
        const guard = createIpGuardHttpGuard<typeof scope>({
            guard: stubGuard,
            hasCredential,
        })
        const request = fakeRequest(undefined, 0)

        await guard(request, scope)
        expect(guardBeforeAuth).toHaveBeenCalledWith('9.9.9.9', true)
        expect(hasCredential).toHaveBeenCalledWith(request)
    })
})

describe('CORS 来源白名单', () => {
    it('白名单内来源返回精确 Allow-Origin 与 Vary', () => {
        const headers = resolveCorsHeaders('https://example.com', ['https://example.com'])
        expect(headers['Access-Control-Allow-Origin']).toBe('https://example.com')
        expect(headers['Vary']).toBe('Origin')
    })

    it('白名单外来源不返回任何头', () => {
        expect(resolveCorsHeaders('https://evil.com', ['https://example.com'])).toEqual({})
    })

    it('白名单含 * 时整项拒绝', () => {
        expect(resolveCorsHeaders('https://example.com', ['https://example.com', '*'])).toEqual({})
    })

    it('来源缺失时不返回任何头', () => {
        expect(resolveCorsHeaders(undefined, ['https://example.com'])).toEqual({})
    })

    it('来源为 null 时不返回任何头', () => {
        expect(resolveCorsHeaders('null', ['null'])).toEqual({})
    })

    it('带路径的来源不返回任何头', () => {
        expect(resolveCorsHeaders('https://example.com/path', ['https://example.com/path'])).toEqual({})
    })

    it('含控制字符的来源不返回任何头', () => {
        expect(resolveCorsHeaders('https://example.com\r\nX-Evil: 1', ['https://example.com\r\nX-Evil: 1'])).toEqual({})
    })

    it('白名单为空时关闭 CORS', () => {
        expect(resolveCorsHeaders('https://example.com', [])).toEqual({})
    })
})

describe('请求体体积双判', () => {
    const guard = createBodySizeGuard<{ bodyBytes: number }>(1024)

    it('声明头超限立即拒绝', () => {
        expect(() => guard(fakeRequest('2048', 10), { bodyBytes: 10 })).toThrow(HttpInputError)
    })

    it('实际字节超限立即拒绝', () => {
        expect(() => guard(fakeRequest(undefined, 2048), { bodyBytes: 2048 })).toThrow(HttpInputError)
    })

    it('声明头缺失但实际字节超限时仍拒绝', () => {
        expect(() => guard(fakeRequest(undefined, 2048), { bodyBytes: 2048 })).toThrow(HttpInputError)
    })

    it('声明头非法时只依赖实际字节数', () => {
        expect(() => guard(fakeRequest('abc', 2048), { bodyBytes: 2048 })).toThrow(HttpInputError)
    })

    it('恰好等于上限时放行', () => {
        expect(() => guard(fakeRequest('1024', 1024), { bodyBytes: 1024 })).not.toThrow()
    })

    it('低于上限且声明头合法时放行', () => {
        expect(() => guard(fakeRequest('512', 512), { bodyBytes: 512 })).not.toThrow()
    })

    it('超限时错误携带 413 状态', () => {
        try {
            guard(fakeRequest('2048', 2048), { bodyBytes: 2048 })
            throw new Error('期望抛出 HttpInputError，实际未抛出')
        } catch (error) {
            expect(error).toBeInstanceOf(HttpInputError)
            if (error instanceof HttpInputError) {
                expect(error.status).toBe(413)
            }
        }
    })
})

describe('日志文本脱敏', () => {
    it('剔除换行与不可见控制字符', () => {
        expect(sanitizeText('dev\r\nname\u0000')).toBe('dev  name')
    })

    it('保留中文与常规标点', () => {
        expect(sanitizeText('客厅电脑：已停用')).toBe('客厅电脑：已停用')
    })

    it('按上限截断', () => {
        expect(sanitizeText('abcdefghij', 4)).toBe('abcd')
    })

    it('默认上限为 200 字符', () => {
        expect(sanitizeText('a'.repeat(300))).toHaveLength(200)
    })
})

describe('实例滑动窗口计数器', () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    it('同一窗口内逐次累加', () => {
        vi.useFakeTimers()
        vi.setSystemTime(0)
        const counter = createWindowCounter()
        expect(counter.bump('k', 1000)).toBe(1)
        expect(counter.bump('k', 1000)).toBe(2)
        expect(counter.bump('k', 1000)).toBe(3)
    })

    it('窗口过期后重新从 1 开始', () => {
        vi.useFakeTimers()
        vi.setSystemTime(0)
        const counter = createWindowCounter()
        counter.bump('k', 1000)
        counter.bump('k', 1000)
        vi.setSystemTime(1500)
        expect(counter.bump('k', 1000)).toBe(1)
    })

    it('不同键互不影响', () => {
        const counter = createWindowCounter()
        counter.bump('a', 60_000)
        counter.bump('a', 60_000)
        expect(counter.bump('b', 60_000)).toBe(1)
    })

    it('reset 后重新从 1 开始', () => {
        const counter = createWindowCounter()
        counter.bump('k', 60_000)
        counter.bump('k', 60_000)
        counter.reset('k')
        expect(counter.bump('k', 60_000)).toBe(1)
    })

    it('容量达上限时淘汰最早插入的键', () => {
        const counter = createWindowCounter({ maxEntries: 2 })
        counter.bump('a', 60_000)
        counter.bump('b', 60_000)
        counter.bump('c', 60_000)
        expect(counter.bump('a', 60_000)).toBe(1)
    })
})

describe('认证头解析', () => {
    it('解析标准 Bearer 令牌', () => {
        expect(extractBearerToken('Bearer abc123')).toBe('abc123')
    })

    it('scheme 大小写不敏感', () => {
        expect(extractBearerToken('bearer abc123')).toBe('abc123')
    })

    it('缺少 Authorization 头返回 null', () => {
        expect(extractBearerToken(undefined)).toBeNull()
    })

    it('scheme 不符返回 null', () => {
        expect(extractBearerToken('Basic abc123')).toBeNull()
    })

    it('令牌含空白返回 null', () => {
        expect(extractBearerToken('Bearer abc 123')).toBeNull()
    })

    it('UA 缺失时返回空串', () => {
        expect(readUserAgent({})).toBe('')
    })

    it('UA 超长时按上限截断', () => {
        expect(readUserAgent({ 'user-agent': 'u'.repeat(300) })).toHaveLength(120)
    })
})

describe('请求方法校验', () => {
    it('方法命中时放行', () => {
        expect(() => assertMethodAllowed('POST', ['POST'])).not.toThrow()
    })

    it('方法大小写不敏感', () => {
        expect(() => assertMethodAllowed('post', ['POST'])).not.toThrow()
    })

    it('方法不匹配时抛 405 输入错误', () => {
        try {
            assertMethodAllowed('GET', ['POST'])
            throw new Error('期望抛出 HttpInputError，实际未抛出')
        } catch (error) {
            expect(error).toBeInstanceOf(HttpInputError)
            if (error instanceof HttpInputError) {
                expect(error.status).toBe(405)
                expect(error.message).toBe('该路径只接受 POST')
            }
        }
    })

    it('多方法集合的默认文案用「或」连接', () => {
        expect(() => assertMethodAllowed('DELETE', ['GET', 'POST'])).toThrow('该路径只接受 GET 或 POST')
    })

    it('自定义文案覆盖默认提示', () => {
        expect(() => assertMethodAllowed('GET', ['POST'], '业务入口只接受 POST')).toThrow('业务入口只接受 POST')
    })
})

describe('实例 TTL 缓存', () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    it('未命中时 hit=false 且 fresh/stale 均为 null', () => {
        const cache = createTtlCache<string>(1000)
        const read = cache.read('k')
        expect(read.hit).toBe(false)
        expect(read.fresh).toBeNull()
        expect(read.stale).toBeNull()
    })

    it('写入后命中并取回原值', () => {
        const cache = createTtlCache<string>(1000)
        cache.set('k', 'value')
        const read = cache.read('k')
        expect(read.hit).toBe(true)
        expect(read.fresh).toBe('value')
    })

    it('缓存 null 值时仍算命中', () => {
        const cache = createTtlCache<string | null>(1000)
        cache.set('k', null)
        expect(cache.read('k').hit).toBe(true)
        expect(cache.read('k').fresh).toBeNull()
    })

    it('过期后 hit=false 但 stale 保留旧值', () => {
        vi.useFakeTimers()
        vi.setSystemTime(0)
        const cache = createTtlCache<string>(1000)
        cache.set('k', 'old')
        vi.setSystemTime(1500)
        const read = cache.read('k')
        expect(read.hit).toBe(false)
        expect(read.stale).toBe('old')
    })

    it('expire 主动过期后保留 stale', () => {
        const cache = createTtlCache<string>(1000)
        cache.set('k', 'old')
        cache.expire('k')
        expect(cache.read('k').hit).toBe(false)
        expect(cache.read('k').stale).toBe('old')
    })

    it('expireAll 让全部键过期但保留值', () => {
        const cache = createTtlCache<string>(1000)
        cache.set('a', 'first')
        cache.set('b', 'second')
        cache.expireAll()
        expect(cache.read('a').stale).toBe('first')
        expect(cache.read('b').stale).toBe('second')
    })

    it('invalidate 后 fresh 与 stale 都清空', () => {
        const cache = createTtlCache<string>(1000)
        cache.set('k', 'old')
        cache.invalidate('k')
        expect(cache.read('k').stale).toBeNull()
    })

    it('容量达上限时淘汰最早插入的键', () => {
        const cache = createTtlCache<string>(1000, { maxEntries: 2 })
        cache.set('a', 'first')
        cache.set('b', 'second')
        cache.set('c', 'third')
        expect(cache.read('a').hit).toBe(false)
        expect(cache.read('a').stale).toBeNull()
        expect(cache.read('c').fresh).toBe('third')
    })

    it('clear 清空全部键', () => {
        const cache = createTtlCache<string>(1000)
        cache.set('a', 'first')
        cache.set('b', 'second')
        cache.clear()
        expect(cache.read('a').hit).toBe(false)
        expect(cache.read('b').hit).toBe(false)
    })
})

describe('副作用安全执行', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('等待版吞掉 Error 并记录脱敏摘要', async () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        await expect(runSideEffectSafely('测试副作用', () => { throw new Error('可跳过') })).resolves.toBeUndefined()
        expect(spy).toHaveBeenCalledWith('[middleware] 测试副作用 失败', '可跳过')
    })

    it('等待版对非 Error 值重抛', async () => {
        const nonError: unknown = '非错误值'
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
        await expect(runSideEffectSafely('测试副作用', () => Promise.reject(nonError))).rejects.toBe(nonError)
    })

    it('等待版处理异步拒绝', async () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        await runSideEffectSafely('异步副作用', async () => {
            await Promise.resolve()
            throw new Error('异步失败')
        })
        expect(spy).toHaveBeenCalledOnce()
    })

    it('等待版成功时不输出日志', async () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        await runSideEffectSafely('成功副作用', () => undefined)
        expect(spy).not.toHaveBeenCalled()
    })

    it('脱离版同步抛出不影响调用方', () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        expect(() => runSideEffectDetached('同步副作用', () => { throw new Error('失败') })).not.toThrow()
        expect(spy).toHaveBeenCalledOnce()
    })

    it('脱离版异步拒绝不向调用方传播', async () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        expect(() => runSideEffectDetached('异步副作用', () => Promise.reject(new Error('失败')))).not.toThrow()
        await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
        expect(spy).toHaveBeenCalledOnce()
    })

    it('脱离版对非 Error 值也只降级记录', () => {
        const nonError: unknown = '非错误值'
        const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        expect(() => runSideEffectDetached('脱离副作用', () => { throw nonError })).not.toThrow()
        expect(spy).toHaveBeenCalledOnce()
    })
})
