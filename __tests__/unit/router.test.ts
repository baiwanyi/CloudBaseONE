/**
 * 编排层单元测试：路由表的静态/动态匹配、404/405 判定、路径参数解码与中间件管道顺序。
 * 关键约束：路由层不产生响应形状（只返回命中或未命中），管道不得重复调用 next()；
 * 动态段与通配段参数必须统一解码，畸形编码抛 400 输入错误而不是 URIError。
 */
import { describe, expect, it } from 'vitest'
import { type CloudFunctionRequest, HttpInputError } from '../../packages/runtime/src/middleware'
import { type PipelineMiddleware, runPipeline } from '../../packages/runtime/src/core/pipeline'
import { createRouteTable } from '../../packages/runtime/src/core/router'

const REQUEST: CloudFunctionRequest = {
    event: null,
    requestId: 'test-request',
    startedAt: 0,
    method: 'GET',
    rawPath: '/',
    path: '/',
    headers: {},
    query: {},
    rawBody: '',
    bodyBytes: 0,
    bodyDigest: '',
    clientIp: null,
}

describe('路由表', () => {
    it('静态路径按方法精确匹配', () => {
        const table = createRouteTable<string>()
        table.register('GET', '/health', 'health')
        expect(table.lookup('GET', '/health')).toEqual({ hit: { value: 'health', params: {} } })
    })

    it('路径存在但方法不符时返回 405 与允许方法', () => {
        const table = createRouteTable<string>()
        table.register('GET', '/health', 'health')
        expect(table.lookup('POST', '/health')).toEqual({ miss: { status: 405, allowed: ['GET'] } })
    })

    it('路径不存在时返回 404 且无允许方法', () => {
        const table = createRouteTable<string>()
        expect(table.lookup('GET', '/unknown')).toEqual({ miss: { status: 404, allowed: [] } })
    })

    it('动态段按注册顺序提取参数', () => {
        const table = createRouteTable<string>()
        table.register('GET', '/clients/:clientId/sessions/:sessionId', 'session')
        expect(table.lookup('GET', '/clients/dev-1/sessions/s-9')).toEqual({
            hit: { value: 'session', params: { clientId: 'dev-1', sessionId: 's-9' } },
        })
    })

    it('缺失前导斜杠可注册，尾部斜杠不视为同一路径', () => {
        const table = createRouteTable<string>()
        table.register('GET', 'health', 'health')
        expect('hit' in table.lookup('GET', '/health')).toBe(true)
        expect(table.lookup('GET', '/health/')).toEqual({ miss: { status: 404, allowed: [] } })
    })

    it('通配方法注册时任意方法都命中', () => {
        const table = createRouteTable<string>()
        table.register('*', '/items', 'list')
        expect(table.lookup('POST', '/items')).toEqual({ hit: { value: 'list', params: {} } })
        expect(table.lookup('GET', '/items')).toEqual({ hit: { value: 'list', params: {} } })
    })

    it('通配段匹配剩余路径（含空串与多段）', () => {
        const table = createRouteTable<string>()
        table.register('*', '/items/*', 'remove-item')
        expect(table.lookup('DELETE', '/items/42')).toEqual({
            hit: { value: 'remove-item', params: { rest: '42' } },
        })
        expect(table.lookup('DELETE', '/items/')).toEqual({
            hit: { value: 'remove-item', params: { rest: '' } },
        })
    })

    it('通配段不在末尾时注册抛错', () => {
        const table = createRouteTable<string>()
        expect(() => table.register('GET', '/a/*/b', 'x')).toThrow('通配段必须位于末尾')
    })

    it('仅注册通配方法时不会产生 405', () => {
        const table = createRouteTable<string>()
        table.register('*', '/any', 'handler')
        expect('hit' in table.lookup('PATCH', '/any')).toBe(true)
    })

    it('动态段方法不符时返回 405', () => {
        const table = createRouteTable<string>()
        table.register('GET', '/clients/:id', 'client')
        expect(table.lookup('DELETE', '/clients/dev-1')).toEqual({ miss: { status: 405, allowed: ['GET'] } })
    })

    it('重复注册同一方法与路径时抛错', () => {
        const table = createRouteTable<string>()
        table.register('GET', '/health', 'a')
        expect(() => table.register('GET', '/health', 'b')).toThrow('路由重复注册')
    })

    it('同一路径形态但参数名不同时注册抛错', () => {
        const table = createRouteTable<string>()
        table.register('GET', '/clients/:clientId', 'read')
        expect(() => table.register('POST', '/clients/:id', 'write')).toThrow('路由参数名冲突')
    })

    it('动态段参数在填充时统一解码', () => {
        const table = createRouteTable<string>()
        table.register('GET', '/clients/:clientId', 'client')
        expect(table.lookup('GET', '/clients/dev-%41bc')).toEqual({
            hit: { value: 'client', params: { clientId: 'dev-Abc' } },
        })
    })

    it('通配段后缀同样统一解码', () => {
        const table = createRouteTable<string>()
        table.register('*', '/items/*', 'remove-item')
        expect(table.lookup('DELETE', '/items/dev-%41bc')).toEqual({
            hit: { value: 'remove-item', params: { rest: 'dev-Abc' } },
        })
    })

    it('畸形百分号编码抛 400 输入错误而非 URIError', () => {
        const table = createRouteTable<string>()
        table.register('GET', '/clients/:clientId', 'client')
        expect(() => table.lookup('GET', '/clients/%zz')).toThrow(HttpInputError)
        try {
            table.lookup('GET', '/clients/%zz')
        } catch (error) {
            expect(error).toBeInstanceOf(HttpInputError)
            expect((error as HttpInputError).status).toBe(400)
            return
        }
        throw new Error('应当抛出 HttpInputError')
    })
})

describe('中间件管道', () => {
    it('按洋葱模型执行前置与后置逻辑', async () => {
        const order: string[] = []
        const middlewares: readonly PipelineMiddleware<{ readonly id: string }>[] = [
            async (_ctx, next) => {
                order.push('a:before')
                await next()
                order.push('a:after')
            },
            async (_ctx, next) => {
                order.push('b:before')
                await next()
                order.push('b:after')
            },
        ]
        await runPipeline(middlewares, { request: REQUEST, scope: { id: 'x' } })
        expect(order).toEqual(['a:before', 'b:before', 'b:after', 'a:after'])
    })

    it('中间件不调用 next() 时视为漏写并抛错', async () => {
        const order: string[] = []
        const middlewares: readonly PipelineMiddleware<null>[] = [
            async () => {
                order.push('only')
            },
        ]
        await expect(runPipeline(middlewares, { request: REQUEST, scope: null })).rejects.toThrow('未调用 next()')
        expect(order).toEqual(['only'])
    })

    it('空管道直接完成，不视为漏写', async () => {
        await expect(runPipeline([], { request: REQUEST, scope: null })).resolves.toBeUndefined()
    })

    it('重复调用 next() 时抛错', async () => {
        const middlewares: readonly PipelineMiddleware<null>[] = [
            async (_ctx, next) => {
                await next()
                await next()
            },
        ]
        await expect(runPipeline(middlewares, { request: REQUEST, scope: null })).rejects.toThrow('next() 被重复调用')
    })

    it('中间件抛错向调用方冒泡', async () => {
        const middlewares: readonly PipelineMiddleware<null>[] = [
            async () => {
                throw new Error('blocked')
            },
        ]
        await expect(runPipeline(middlewares, { request: REQUEST, scope: null })).rejects.toThrow('blocked')
    })
})
