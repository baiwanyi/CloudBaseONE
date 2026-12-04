/**
 * 中间件安全能力单元测试：CORS、安全响应头基线、日志脱敏、窗口计数、TTL 缓存、
 * 认证头解析、方法校验、副作用安全执行与请求体上限。
 * 复用约定：直接调用 middleware 导出的纯函数与守卫工厂，不依赖数据库与网络；
 * 断言逐项独立，覆盖命中、未命中、畸形输入与边界值。
 * 关键约束：白名单含 `*` 必须整项拒绝；附加头大小写不同也不得覆盖安全基线；
 * 窗口计数与 TTL 缓存按时间重置并受容量上限约束，请求体超限必须抛 413。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    assertCorsOrigins,
    assertMethodAllowed,
    buildCloudFunctionRequest,
    createBaseScope,
    createHttpFunction,
    createLockoutTable,
    createRateLimiter,
    createTtlCache,
    createWindowCounter,
    DEFAULT_MAX_BODY_BYTES,
    type DispatchResult,
    extractBearerToken,
    HttpInputError,
    normalizeIp,
    readUserAgent,
    type RequestScopeBase,
    renderResponse,
    resolveClientIp,
    resolveCorsHeaders,
    resolvePreflightHeaders,
    runSideEffectDetached,
    runSideEffectSafely,
    sanitizeText,
} from '../../packages/runtime/src/middleware'

describe('CORS 来源白名单', () => {
    it('白名单内来源返回精确 Allow-Origin、Vary 与暴露头', () => {
        const headers = resolveCorsHeaders('https://example.com', ['https://example.com'])
        expect(headers['Access-Control-Allow-Origin']).toBe('https://example.com')
        expect(headers['Vary']).toBe('Origin')
        expect(headers['Access-Control-Expose-Headers']).toBe('Retry-After')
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

describe('CORS 配置校验', () => {
    it('白名单含 * 时构造期抛错', () => {
        expect(() => assertCorsOrigins(['*'])).toThrow('不允许 *')
    })

    it('带路径的来源构造期抛错', () => {
        expect(() => assertCorsOrigins(['https://example.com/path'])).toThrow('非法来源')
    })

    it('非 http(s) 来源构造期抛错', () => {
        expect(() => assertCorsOrigins(['ftp://example.com'])).toThrow('非法来源')
    })

    it('合法来源通过校验', () => {
        expect(() => assertCorsOrigins(['https://example.com', 'http://localhost:3000'])).not.toThrow()
    })
})

describe('入口工厂 CORS 构造期校验', () => {
    /** 构造最小入口：只用于触发 corsOrigins 的构造期校验 */
    function build(corsOrigins: readonly string[]): (event: unknown) => Promise<{ readonly statusCode: number }> {
        return createHttpFunction<RequestScopeBase, string>({
            createScope: createBaseScope,
            corsOrigins,
            dispatch: (): Promise<DispatchResult<string>> => Promise.resolve({ status: 200, payload: 'ok' }),
            normalizeError: (): DispatchResult<string> => ({ status: 500, payload: 'error' }),
        })
    }

    it('数组形态含 * 时构造即抛错', () => {
        expect(() => build(['*'])).toThrow('不允许 *')
    })

    it('数组形态合法来源可正常构造', () => {
        expect(() => build(['https://example.com'])).not.toThrow()
    })
})

describe('CORS 预检与空体响应', () => {
    it('命中白名单时回显请求方法与请求头并带 Max-Age', () => {
        const headers = resolvePreflightHeaders(
            'https://example.com',
            ['https://example.com'],
            'post',
            'authorization,content-type',
        )
        expect(headers['Access-Control-Allow-Origin']).toBe('https://example.com')
        expect(headers['Access-Control-Allow-Methods']).toBe('POST')
        expect(headers['Access-Control-Allow-Headers']).toBe('authorization,content-type')
        expect(headers['Access-Control-Max-Age']).toBe('600')
        expect(headers['Vary']).toBe('Origin')
    })

    it('来源不在白名单时不回写任何 Allow-* 头', () => {
        const headers = resolvePreflightHeaders('https://evil.test', ['https://example.com'], 'POST', 'authorization')
        expect(headers).toEqual({})
    })

    it('请求头声明含控制字符时整项丢弃，避免响应头注入', () => {
        const headers = resolvePreflightHeaders(
            'https://example.com',
            ['https://example.com'],
            'POST',
            'authorization\r\nX-Injected: 1',
        )
        expect(headers['Access-Control-Allow-Headers']).toBeUndefined()
        expect(headers['Access-Control-Allow-Methods']).toBe('POST')
    })

    it('204 响应不带 body 且保留安全头与附加头', () => {
        const response = renderResponse(204, null, { 'Access-Control-Max-Age': '600' })
        expect(response.statusCode).toBe(204)
        expect(response.body).toBe('')
        expect(response.isBase64Encoded).toBe(false)
        expect(response.headers['Access-Control-Max-Age']).toBe('600')
        expect(response.headers['X-Content-Type-Options']).toBe('nosniff')
    })
})

describe('安全响应头基线', () => {
    it('附加头大小写不同也不得覆盖安全基线', () => {
        const response = renderResponse(200, { ok: true }, {
            'content-type': 'text/html',
            'strict-transport-security': 'max-age=0',
            'x-frame-options': 'ALLOWALL',
        })
        expect(response.headers['Content-Type']).toBe('application/json; charset=utf-8')
        expect(response.headers['Strict-Transport-Security']).toBe('max-age=31536000; includeSubDomains')
        expect(response.headers['X-Frame-Options']).toBe('DENY')
        expect(response.headers['content-type']).toBeUndefined()
        expect(response.headers['strict-transport-security']).toBeUndefined()
        expect(response.headers['x-frame-options']).toBeUndefined()
    })

    it('附加头之间按大小写不敏感去重，先出现的生效', () => {
        const response = renderResponse(200, {}, {
            'X-Trace-Id': 'first',
            'x-trace-id': 'second',
        })
        expect(response.headers['X-Trace-Id']).toBe('first')
        expect(response.headers['x-trace-id']).toBeUndefined()
    })
})

describe('来源 IP 解析', () => {
    it('候选字段命中时返回规范化后的值', () => {
        expect(resolveClientIp({ requestContext: { sourceIp: '001.002.003.004' } })).toBe('1.2.3.4')
    })

    it('候选字段值非法时继续尝试下一个候选', () => {
        expect(resolveClientIp({ requestContext: { sourceIp: 'unknown', clientIp: '10.0.0.1' } })).toBe('10.0.0.1')
    })

    it('不按字段名后缀兜底，避免客户端可写字段伪造来源 IP', () => {
        const event = { requestContext: { appId: 'env-xxx', xRealIp: '1.2.3.4', upstreamSourceIp: '::ffff:192.168.1.1' } }
        expect(resolveClientIp(event)).toBeNull()
    })

    it('指定字段时只认该字段，不做兜底', () => {
        const event = { requestContext: { sourceIp: '10.0.0.1', otherIp: '10.0.0.2' } }
        expect(resolveClientIp(event, 'otherIp')).toBe('10.0.0.2')
        expect(resolveClientIp(event, 'missing')).toBeNull()
    })

    it('没有合法 IP 时返回 null', () => {
        expect(resolveClientIp({ requestContext: { appId: 'env', requestId: 'abc' } })).toBeNull()
        expect(resolveClientIp({})).toBeNull()
        expect(resolveClientIp(null)).toBeNull()
    })

    it('绝不读取请求头中的转发字段', () => {
        const event = { headers: { 'x-forwarded-for': '1.2.3.4' }, requestContext: {} }
        expect(resolveClientIp(event)).toBeNull()
    })

    it('规范化 IPv6 时统一小写并去掉 zone id', () => {
        expect(normalizeIp('FE80::1%eth0')).toBe('fe80::1')
    })
})

describe('日志文本脱敏', () => {
    it('剔除换行与不可见控制字符', () => {
        expect(sanitizeText('dev\r\nname\u0000')).toBe('dev  name')
    })

    it('保留中文与常规标点', () => {
        expect(sanitizeText('客厅电脑：已停用')).toBe('客厅电脑：已停用')
    })

    it('按码点截断，不把代理对劈成半个字符', () => {
        expect(sanitizeText('😀😀😀', 2)).toBe('😀😀')
        expect(sanitizeText('😀😀😀', 2)).toHaveLength(4)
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

    it('缓存 null 值时 getOrLoad 不触发回源', async () => {
        const cache = createTtlCache<string | null>(1000)
        cache.set('k', null)
        const loader = vi.fn(async (): Promise<string | null> => 'loaded')
        await expect(cache.getOrLoad('k', loader)).resolves.toBeNull()
        expect(loader).not.toHaveBeenCalled()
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

describe('请求体上限', () => {
    /** 最小构建选项：只关注体积判定，其余字段给确定性值 */
    const baseOptions = {
        pathPrefix: '',
        requestId: 'test-request',
        startedAt: 0,
        digestBody: undefined,
        resolveClientIp: () => null,
    }

    it('未超限时正常归一并计量字节数', () => {
        const request = buildCloudFunctionRequest(
            { httpMethod: 'POST', path: '/x', body: '{"a":1}' },
            { ...baseOptions, maxBodyBytes: 1024 },
        )
        expect(request.bodyBytes).toBe(7)
        expect(request.rawBody).toBe('{"a":1}')
    })

    it('超过上限时抛 413 输入错误', () => {
        expect(() => buildCloudFunctionRequest(
            { httpMethod: 'POST', path: '/x', body: 'x'.repeat(64) },
            { ...baseOptions, maxBodyBytes: 16 },
        )).toThrow(HttpInputError)
    })

    it('超限错误保留 413 状态码与中文文案', () => {
        try {
            buildCloudFunctionRequest({ body: 'x'.repeat(64) }, { ...baseOptions, maxBodyBytes: 16 })
        } catch (error) {
            expect(error).toBeInstanceOf(HttpInputError)
            expect((error as HttpInputError).status).toBe(413)
            expect((error as HttpInputError).message).toContain('16')
            return
        }
        throw new Error('应当抛出 HttpInputError')
    })

    it('未指定上限时不限制体积', () => {
        const request = buildCloudFunctionRequest(
            { body: 'x'.repeat(64) },
            { ...baseOptions, maxBodyBytes: undefined },
        )
        expect(request.bodyBytes).toBe(64)
    })

    it('默认上限为正数', () => {
        expect(DEFAULT_MAX_BODY_BYTES).toBeGreaterThan(0)
    })
})

describe('实例锁定表', () => {
    it('容量打满时先清理过期锁，不挤掉仍在锁定期内的键', () => {
        const table = createLockoutTable({ maxEntries: 2 })
        table.lock('active', Date.now() + 60_000)
        table.lock('expired', Date.now() - 1)

        table.lock('new', Date.now() + 60_000)

        expect(table.lockedUntil('active')).not.toBeNull()
        expect(table.lockedUntil('new')).not.toBeNull()
    })

    it('未过期的锁按截止时间返回，已过期视为未锁定', () => {
        const table = createLockoutTable()
        const until = Date.now() + 1_000
        table.lock('active', until)
        table.lock('expired', Date.now() - 1)

        expect(table.lockedUntil('active')).toBe(until)
        expect(table.lockedUntil('expired')).toBeNull()
    })
})

describe('实例令牌桶', () => {
    const limited = (retryAfterSeconds: number): HttpInputError => new HttpInputError(`限流 ${retryAfterSeconds}`, 429)

    it('未超出 burst 时逐次放行', () => {
        const limiter = createRateLimiter({ limited })
        expect(() => limiter.take('client', 1, 2)).not.toThrow()
        expect(() => limiter.take('client', 1, 2)).not.toThrow()
    })

    it('令牌耗尽后抛出注入的限流错误', () => {
        const limiter = createRateLimiter({ limited })
        limiter.take('client', 1, 1)
        expect(() => limiter.take('client', 1, 1)).toThrow(HttpInputError)
    })

    it('burst 非正数时首次调用即拒绝', () => {
        const limiter = createRateLimiter({ limited })
        expect(() => limiter.take('client', 5, 0)).toThrow(HttpInputError)
    })

    it('qps 非正数时即使 burst 充足也拒绝', () => {
        const limiter = createRateLimiter({ limited })
        expect(() => limiter.take('client', 0, 10)).toThrow(HttpInputError)
    })

    it('时钟回拨时不补充令牌，也不产生负计数', () => {
        vi.useFakeTimers()
        try {
            vi.setSystemTime(10_000)
            const limiter = createRateLimiter({ limited })
            limiter.take('client', 1, 1)
            vi.setSystemTime(5_000)
            expect(() => limiter.take('client', 1, 1)).toThrow(HttpInputError)
            vi.setSystemTime(6_000)
            expect(() => limiter.take('client', 1, 1)).not.toThrow()
        } finally {
            vi.useRealTimers()
        }
    })
})
