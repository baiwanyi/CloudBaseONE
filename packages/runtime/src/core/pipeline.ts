/**
 * 中间件管道：以 `next()` 组成洋葱模型，前置逻辑在 handler 之前、后置逻辑在之后执行。
 * 复用约定：中间件只操作请求与作用域，不负责写响应；中断靠抛错，由入口工厂的错误归一统一映射；
 * 与既有 HttpGuard 并存——守卫在管道之前串行执行，管道负责需要「环绕」能力的横切逻辑。
 * 关键约束：`next()` 不可重复调用（重入直接抛错，避免后置逻辑执行两次）；
 * 管道不吞异常，任何中间件抛错都向调用方冒泡；
 * 中间件必须调用 `next()`，未调用视为漏写并直接抛错——否则入口会继续执行 handler，
 * 让「不调 next 即拦截」的直觉变成静默放行。
 */
import type { CloudFunctionRequest } from '../middleware/http/types'

/** 管道上下文：请求快照与业务作用域 */
export interface PipelineContext<TScope> {
    readonly request: CloudFunctionRequest
    readonly scope: TScope
}

/** 中间件：调用 `next()` 表示继续，抛错表示中断 */
export type PipelineMiddleware<TScope> = (ctx: PipelineContext<TScope>, next: () => Promise<void>) => Promise<void>

/** 串行执行中间件管道：未走到末端视为漏写 next()，直接抛错而不是静默放行 handler */
export async function runPipeline<TScope>(
    middlewares: readonly PipelineMiddleware<TScope>[],
    ctx: PipelineContext<TScope>,
): Promise<void> {
    let lastIndex = -1
    let isReachedEnd = middlewares.length === 0
    let originalError: unknown

    async function dispatch(position: number): Promise<void> {
        if (position <= lastIndex) {
            throw new Error('中间件 next() 被重复调用')
        }
        lastIndex = position
        const middleware = middlewares[position]
        if (middleware === undefined) {
            isReachedEnd = true
            return
        }
        try {
            await middleware(ctx, () => dispatch(position + 1))
        } catch (error) {
            // 中间件可捕获下游异常后不重抛；保留首个原始错误，避免被「未调用 next」替换
            if (originalError === undefined) originalError = error
            throw error
        }
    }

    try {
        await dispatch(0)
    } catch {
        if (originalError instanceof Error) throw originalError
        if (originalError !== undefined) throw new Error('中间件执行失败（非 Error 异常）')
        throw new Error('中间件 next() 被重复调用')
    }
    if (!isReachedEnd) {
        // 中间件吞掉下游异常且未走到末端：优先抛出原始错误，保留业务码与文案
        if (originalError instanceof Error) throw originalError
        if (originalError !== undefined) throw new Error('中间件执行失败（非 Error 异常）')
        throw new Error('中间件未调用 next()：拦截请抛出业务错误，不要静默跳过')
    }
}
