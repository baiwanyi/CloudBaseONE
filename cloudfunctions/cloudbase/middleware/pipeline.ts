/**
 * 全局管道中间件：统一解析来源 IP 到作用域。
 * 复用约定：实现 runtime 的 PipelineMiddleware 契约，管道在路由匹配前执行；
 * 来源 IP 解析复用 lib/ipGuard 的按值兜底实现，配置由 lib/config 注入。
 * 关键约束：只写作用域字段、不写响应；异常由入口工厂统一归一；
 * 必须调用一次 next()，漏调由 runPipeline 抛错。
 */
import type { PipelineMiddleware } from '../../../packages/runtime/src/core'
import type { CloudbaseScope } from './context'
import { getConfig } from '../lib/config'
import { resolveClientIp } from '../lib/ipGuard'

/** 来源 IP 中间件：按配置字段与按值兜底解析后回填作用域 */
export const resolveScopeClientIp: PipelineMiddleware<CloudbaseScope> = async (ctx, next): Promise<void> => {
    ctx.scope.clientIp = resolveClientIp(ctx.request.event, getConfig())
    await next()
}
