/**
 * 云函数声明式入口：把「路由表 + 中间件管道 + 统一出口」组合为一个事件处理器。
 * 复用约定：复用 createHttpFunction 的完整编排（requestId、解析、守卫、错误归一、日志、响应渲染），
 * 本模块只补「路由匹配」与「未命中的形状由业务声明」，不新增响应语义。
 * 关键约束：onMiss 必须由调用方提供（404/405 的文案与错误码属业务契约，框架不预设）；
 * 路由未命中时不执行中间件管道，也不执行路由级守卫，避免为无主请求产生副作用与鉴权开销；
 * 执行顺序固定为「全局守卫 → 路由匹配 → 管道 → 路由级守卫 → handler」：鉴权属路由级，
 * 因为同一函数内不同端点的鉴权方式不同；管道走完才调用 handler，中间件漏写 next() 由
 * runPipeline 抛错，不会静默放行。
 */
import { type PipelineContext, type PipelineMiddleware, runPipeline } from './pipeline'
import { createRouteTable, type RouteMiss } from './router'
import type { CloudFunctionRequest, DispatchResult, HttpResponse, RequestScopeBase } from '../middleware/http/types'
import { type HttpFunctionOptions, createHttpFunction } from '../middleware/app-factory'
import { type HttpGuard, runGuards } from '../middleware/middleware-chain'

/** 路由上下文：管道上下文 + 动态段参数 */
export interface RouteContext<TScope> extends PipelineContext<TScope> {
    readonly params: Readonly<Record<string, string>>
}

/** 路由处理器：返回分发结果，可同步或异步 */
export type RouteHandler<TScope, TPayload> = (
    ctx: RouteContext<TScope>,
) => DispatchResult<TPayload> | Promise<DispatchResult<TPayload>>

/** 一条路由声明 */
export interface RouteDefinition<TScope, TPayload> {
    readonly method: string
    readonly path: string
    readonly handler: RouteHandler<TScope, TPayload>
    /** 路由级守卫：仅在命中该路由后、handler 之前串行执行 */
    readonly guards?: readonly HttpGuard<TScope>[]
}

/** defineFunction 选项：除 dispatch 外完整透传入口工厂选项 */
export interface DefineFunctionOptions<TScope extends RequestScopeBase, TPayload>
    extends Omit<HttpFunctionOptions<TScope, TPayload>, 'dispatch'> {
    readonly routes: readonly RouteDefinition<TScope, TPayload>[]
    readonly middlewares?: readonly PipelineMiddleware<TScope>[]
    readonly onMiss: (ctx: PipelineContext<TScope>, miss: RouteMiss) => DispatchResult<TPayload> | Promise<DispatchResult<TPayload>>
}

/** 创建符合平台「事件进、响应出」约定的函数入口 */
export function defineFunction<TScope extends RequestScopeBase, TPayload>(
    options: DefineFunctionOptions<TScope, TPayload>,
): (event: unknown) => Promise<HttpResponse> {
    const { middlewares = [], onMiss, routes, ...rest } = options
    const table = createRouteTable<RouteDefinition<TScope, TPayload>>()
    for (const route of routes) {
        table.register(route.method, route.path, route)
    }

    return createHttpFunction<TScope, TPayload>({
        ...rest,
        dispatch: async (request: CloudFunctionRequest, scope: TScope): Promise<DispatchResult<TPayload>> => {
            const ctx: PipelineContext<TScope> = { request, scope }
            await runPipeline(middlewares, ctx)
            const found = table.lookup(request.method, request.path)
            if ('miss' in found) {
                return await onMiss(ctx, found.miss)
            }
            await runGuards(found.hit.value.guards ?? [], request, scope)
            return found.hit.value.handler({ ...ctx, params: found.hit.params })
        },
    })
}
