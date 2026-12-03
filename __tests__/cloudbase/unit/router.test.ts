/**
 * 编排层单元测试：路由表的静态/动态匹配、404/405 判定与中间件管道顺序。
 * 关键约束：路由层不产生响应形状（只返回命中或未命中），管道不得重复调用 next()。
 */
import { describe, expect, it } from 'vitest'
import { type PipelineMiddleware, runPipeline } from '../../../cloudbase/packages/runtime/src/core/pipeline'
import { createRouteTable } from '../../../cloudbase/packages/runtime/src/core/router'
import type { CloudFunctionRequest } from '../../../cloudbase/packages/runtime/src/middleware'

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
        table.register('*', '/v1/invoke', 'invoke')
        expect(table.lookup('POST', '/v1/invoke')).toEqual({ hit: { value: 'invoke', params: {} } })
        expect(table.lookup('GET', '/v1/invoke')).toEqual({ hit: { value: 'invoke', params: {} } })
    })

    it('通配段匹配剩余路径（含空串与多段）', () => {
        const table = createRouteTable<string>()
        table.register('*', '/v1/security/ips/*', 'delete-ip')
        expect(table.lookup('DELETE', '/v1/security/ips/1.2.3.4')).toEqual({
            hit: { value: 'delete-ip', params: { rest: '1.2.3.4' } },
        })
        expect(table.lookup('DELETE', '/v1/security/ips/')).toEqual({
            hit: { value: 'delete-ip', params: { rest: '' } },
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

    it('中间件不调用 next() 时其后置逻辑短路', async () => {
        const order: string[] = []
        const middlewares: readonly PipelineMiddleware<null>[] = [
            async () => {
                order.push('only')
            },
        ]
        await runPipeline(middlewares, { request: REQUEST, scope: null })
        expect(order).toEqual(['only'])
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
