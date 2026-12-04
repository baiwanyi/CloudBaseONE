/**
 * 云函数作用域：在设备鉴权公共作用域之上承载单调时钟起点。
 * 复用约定：基础字段由 lib/response 的 createRouteScope 生成，本模块只追加计时字段；
 * 入口与包络统一从该起点计算耗时，不受系统时钟回拨影响。
 * 关键约束：作用域不得承载原始请求体、请求头、密钥或令牌明文。
 */
import type { ScopeSeed } from '../../../packages/runtime/src/middleware'
import { createRouteScope, type RouteScope } from '../lib/response'

/** 云函数作用域：路由公共字段 + 单调时钟起点 */
export interface CloudbaseScope extends RouteScope {
    readonly startMono: number
}

/** 创建作用域：复用 lib/response 的工厂并补单调起点 */
export function createCloudbaseScope(seed: ScopeSeed): CloudbaseScope {
    return { ...createRouteScope(seed, 'cloudbase/router'), startMono: performance.now() }
}
