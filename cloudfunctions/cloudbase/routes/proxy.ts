/**
 * 链式代理路由声明：把公众号业务调用与账号资料同步收敛到 cloudbase 的单一代理入口。
 * 复用约定：路径与方法白名单在本文件声明，业务编排落在 handlers/，响应包络与错误归一复用 lib/response；
 * 方法校验先于动作赋值，保证 405 响应中的 action 保持未识别值。
 * 关键约束：两个端点只接受 POST，请求体原样交给处理器，不在此处解析或回显任何字段。
 */
import { handleProxyAccountSync } from './handlers/proxyAccountSync'
import { handleProxyInvoke } from './handlers/proxyInvoke'
import type { RoutePayload, RouteScope } from '../lib/response'
import { type RouteContext, type RouteDefinition } from '../../../packages/runtime/src/core'
import { type DispatchResult, assertMethodAllowed } from '../../../packages/runtime/src/middleware'
import { ENDPOINT_MESSAGES } from '../lib/messages'

/** 代理端点在 `/cloudbase` 之下的挂载点：客户端 baseUrl 为 `/cloudbase/device` */
const PROXY_ROOT = '/device/proxy'

/** 未识别动作名：方法校验失败时保留在作用域里 */
const UNKNOWN_ACTION = 'proxy/unknown'

/** 构造代理路由：先断言方法，再写入动作名并交给处理器 */
function createProxyRoute(
    endpoint: string,
    action: string,
    run: (ctx: RouteContext<RouteScope>) => Promise<DispatchResult<RoutePayload<Record<string, unknown>>>>,
): RouteDefinition<RouteScope, RoutePayload<Record<string, unknown>>> {
    return {
        method: '*',
        path: `${PROXY_ROOT}${endpoint}`,
        handler: async (ctx: RouteContext<RouteScope>): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> => {
            ctx.scope.action = UNKNOWN_ACTION
            assertMethodAllowed(ctx.request.method, ['POST'], ENDPOINT_MESSAGES.methodPost)
            ctx.scope.action = action
            return run(ctx)
        },
    }
}

/** 代理路由声明 */
export const proxyRoutes: readonly RouteDefinition<RouteScope, RoutePayload<Record<string, unknown>>>[] = [
    createProxyRoute('/v1/invoke', 'proxy/v1/invoke', (ctx) => handleProxyInvoke(ctx.request, ctx.scope)),
    createProxyRoute('/v1/accounts/sync', 'proxy/v1/accounts/sync', (ctx) => handleProxyAccountSync(ctx.request, ctx.scope)),
]
