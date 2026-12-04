/**
 * 健康检查作用域：在请求公共字段之上承载配置探针与单调时钟起点。
 * 复用约定：基础字段由 middleware 的 createBaseScope 生成，本模块只追加健康函数专属字段；
 * 探针在创建作用域时确定，耗时由单调时钟计算，避免 Date.now() 回拨产生负值。
 * 关键约束：任何字段都不得承载密钥、环境 ID、请求头或请求体。
 */
import { getPlatformConfig } from './config'
import type { RequestScopeBase, ScopeSeed } from '../../../packages/runtime/src/middleware'
import type { PlatformConfigProbe } from './config'
import { createBaseScope } from '../../../packages/runtime/src/middleware'

/** 健康检查作用域：探针只读，单调时钟起点供响应与日志共用 */
export interface HealthScope extends RequestScopeBase {
    readonly probe: PlatformConfigProbe
    readonly startMono: number
}

/** 创建作用域：复用基础工厂并注入配置探针与单调起点 */
export function createHealthScope(seed: ScopeSeed): HealthScope {
    return { ...createBaseScope(seed), probe: getPlatformConfig(), startMono: performance.now() }
}
