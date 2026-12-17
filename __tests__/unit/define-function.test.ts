/**
 * 声明式入口单元测试：路由级守卫的执行时机、顺序、短路语义与作用域回填。
 * 复用约定：直接构造最小 defineFunction 入口，用共享顺序数组断言跨阶段执行次序。
 * 关键约束：全局守卫先于路由级守卫；路由未命中时不得执行任何路由级守卫；
 * 守卫抛错必须中断 handler，不得静默放行；守卫回填的作用域字段必须能被 handler 读到。
 */
import { describe, expect, it } from 'vitest'
import { defineFunction, type DefineFunctionOptions } from '../../packages/runtime/src/core'
import { createBaseScope, type DispatchResult, type HttpGuard, type RequestScopeBase } from '../../packages/runtime/src/middleware'

/** 测试作用域：记录守卫与处理器的执行顺序 */
interface TestScope extends RequestScopeBase {
    readonly order: string[]
}

/** 构造最小入口选项：只注册一条 GET /hit 路由，守卫与处理器都写入同一个顺序数组 */
function buildOptions(
    order: string[],
    routeGuards: readonly HttpGuard<TestScope>[],
): DefineFunctionOptions<TestScope, string> {
    return {
        createScope: (seed): TestScope => ({ ...createBaseScope(seed), order }),
        guards: [
            (): void => {
                order.push('global')
            },
        ],
        routes: [
            {
                method: 'GET',
                path: '/hit',
                guards: routeGuards,
                handler: (): DispatchResult<string> => {
                    order.push('handler')
                    return { status: 200, payload: 'ok' }
                },
            },
        ],
        onMiss: (): DispatchResult<string> => {
            order.push('miss')
            return { status: 404, payload: 'miss' }
        },
        normalizeError: (): DispatchResult<string> => {
            order.push('error')
            return { status: 500, payload: 'error' }
        },
    }
}

describe('路由级守卫', () => {
    it('命中路由时按「全局 → 路由级 → handler」执行', async () => {
        const order: string[] = []
        const main = defineFunction<TestScope, string>(buildOptions(order, [
            (): void => {
                order.push('route')
            },
        ]))

        const response = await main({ httpMethod: 'GET', path: '/hit', headers: {} })

        expect(response.statusCode).toBe(200)
        expect(order).toEqual(['global', 'route', 'handler'])
    })

    it('路由未命中时不执行路由级守卫', async () => {
        const order: string[] = []
        const main = defineFunction<TestScope, string>(buildOptions(order, [
            (): void => {
                order.push('route')
            },
        ]))

        const response = await main({ httpMethod: 'GET', path: '/other', headers: {} })

        expect(response.statusCode).toBe(404)
        expect(order).toEqual(['global', 'miss'])
    })

    it('守卫抛错时中断 handler 并交由错误归一', async () => {
        const order: string[] = []
        const main = defineFunction<TestScope, string>(buildOptions(order, [
            (): void => {
                throw new Error('blocked')
            },
        ]))

        const response = await main({ httpMethod: 'GET', path: '/hit', headers: {} })

        expect(response.statusCode).toBe(500)
        expect(order).toEqual(['global', 'error'])
    })

    it('多个路由级守卫按声明顺序串行执行', async () => {
        const order: string[] = []
        const main = defineFunction<TestScope, string>(buildOptions(order, [
            (): void => {
                order.push('route-1')
            },
            async (): Promise<void> => {
                await Promise.resolve()
                order.push('route-2')
            },
        ]))

        await main({ httpMethod: 'GET', path: '/hit', headers: {} })

        expect(order).toEqual(['global', 'route-1', 'route-2', 'handler'])
    })

    it('守卫回填的作用域字段可被 handler 读到', async () => {
        const order: string[] = []
        const main = defineFunction<TestScope, string>(buildOptions(order, [
            (request, scope): void => {
                scope.order.push(`ip:${request.clientIp ?? 'none'}`)
            },
        ]))

        await main({
            httpMethod: 'GET',
            path: '/hit',
            headers: {},
            requestContext: { sourceIp: '1.2.3.4' },
        })

        expect(order).toEqual(['global', 'ip:1.2.3.4', 'handler'])
    })

    it('未声明路由级守卫时只执行全局守卫与 handler', async () => {
        const order: string[] = []
        const main = defineFunction<TestScope, string>(buildOptions(order, []))

        await main({ httpMethod: 'GET', path: '/hit', headers: {} })

        expect(order).toEqual(['global', 'handler'])
    })
})

/** 从测试用上下文对象读取 openId 字段：模拟业务 createScope 的收窄方式 */
function readOpenId(value: unknown): string {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return ''
    const record = value as Record<string, unknown>
    return typeof record['openId'] === 'string' ? record['openId'] : ''
}

describe('入口上下文透传', () => {
    it('把云函数入口第二个参数透传给 createScope 并可用于作用域', async () => {
        interface ContextScope extends RequestScopeBase {
            readonly order: string[]
            readonly openId: string
        }
        const received: unknown[] = []
        let seenIdentity = ''
        const main = defineFunction<ContextScope, string>({
            createScope: (seed, runtimeContext): ContextScope => {
                received.push(runtimeContext)
                return { ...createBaseScope(seed), order: [], openId: readOpenId(runtimeContext) }
            },
            routes: [{
                method: 'GET',
                path: '/hit',
                handler: (ctx): DispatchResult<string> => {
                    seenIdentity = ctx.scope.openId
                    return { status: 200, payload: 'ok' }
                },
            }],
            onMiss: (): DispatchResult<string> => ({ status: 404, payload: 'miss' }),
            normalizeError: (): DispatchResult<string> => ({ status: 500, payload: 'error' }),
        })
        const runtimeContext = { openId: 'openid-1' }

        const response = await main({ httpMethod: 'GET', path: '/hit', headers: {} }, runtimeContext)

        expect(response.statusCode).toBe(200)
        expect(received).toEqual([runtimeContext])
        expect(seenIdentity).toBe('openid-1')
    })

    it('未传第二个参数时 createScope 收到 undefined', async () => {
        const received: unknown[] = []
        const main = defineFunction<TestScope, string>({
            createScope: (seed, runtimeContext): TestScope => {
                received.push(runtimeContext)
                return { ...createBaseScope(seed), order: [] }
            },
            routes: [{ method: 'GET', path: '/hit', handler: (): DispatchResult<string> => ({ status: 200, payload: 'ok' }) }],
            onMiss: (): DispatchResult<string> => ({ status: 404, payload: 'miss' }),
            normalizeError: (): DispatchResult<string> => ({ status: 500, payload: 'error' }),
        })

        await main({ httpMethod: 'GET', path: '/hit', headers: {} })

        expect(received).toEqual([undefined])
    })
})
