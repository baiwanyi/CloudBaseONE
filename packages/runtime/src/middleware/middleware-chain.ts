/**
 * 前置守卫链：按声明顺序串行执行，任一守卫抛出即中断并交由入口的错误归一处理。
 * 复用约定：守卫只负责「拒绝」副作用（抛业务错误）或补充作用域字段，不返回响应体；
 * 新增云函数把鉴权、体积、限流等前置检查注册为守卫即可，无需在入口重复编排。
 * 关键约束：串行执行是刻意设计——限流与鉴权有先后依赖，并行会放大竞态；
 * 守卫内抛出的错误必须是业务错误类型，否则会被入口归入 500。
 */
import type { CloudFunctionRequest } from './http/types'

/** 前置守卫：在分发之前执行，抛错即中止本次请求 */
export type HttpGuard<TScope> = (request: CloudFunctionRequest, scope: TScope) => void | Promise<void>

/** 串行执行守卫链：空数组时函数仍返回 Promise（async 语义），但不会调用任何守卫 */
export async function runGuards<TScope>(guards: readonly HttpGuard<TScope>[], request: CloudFunctionRequest, scope: TScope): Promise<void> {
    for (const guard of guards) {
        await guard(request, scope)
    }
}
