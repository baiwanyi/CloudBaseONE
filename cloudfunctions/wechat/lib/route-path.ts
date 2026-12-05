/**
 * 入口路径适配：补回被网关剥掉的 /wechat 前缀，并从路径中解析账号段。
 * 复用约定：事件形状判定复用 runtime 的 isRecord；本模块只处理字符串，不做业务分发。
 * 关键约束：挂载路径本身不带尾斜杠时补成 /wechat/，否则框架只剥 `${prefix}/` 的规则会让根路径落到 404；
 * 只识别固定的四个路由根，避免把任意路径误判为挂载前缀。
 */
import { isRecord } from '../../../packages/runtime/src/middleware'

/** 统一网关前缀 */
export const API_PREFIX = '/wechat'

/** 本函数对外暴露的路由根 */
const ROUTE_ROOTS = ['/admin', '/api', '/callback', '/health', '/proxy'] as const

/** 读取事件路径：网关可能已剥掉前缀，按路由根补回 */
export function readHttpPath(event: unknown): string {
    if (!isRecord(event)) return '/'
    const path = event['path']
    if (typeof path !== 'string') return '/'
    const normalized = path.split('?')[0] ?? '/'
    if (normalized === API_PREFIX) return `${API_PREFIX}/`
    if (ROUTE_ROOTS.some((root) => normalized === root || normalized.startsWith(`${root}/`))) {
        return `${API_PREFIX}${normalized}`
    }
    return normalized
}

/** 把补全后的路径写回事件：入口工厂从事件里读 path */
export function withPath(event: unknown, path: string): unknown {
    return isRecord(event) ? { ...event, path } : event
}

/** 路径中的账号段与剩余路径 */
export interface PathAccount {
    readonly account: string
    readonly rest: string
}

/**
 * 从剥前缀后的路径解析账号：
 * `/api/{account}/...` 与 `/callback/{account}` 两类；其余路径返回 null。
 */
export function parseAccountPath(path: string): PathAccount | null {
    const segments = path.split('/').filter((segment) => segment.length > 0)
    const root = segments[0]
    const account = segments[1]
    if (root === 'api' && account !== undefined && segments.length >= 2) {
        return { account, rest: `/${segments.slice(2).join('/')}` }
    }
    if (root === 'callback' && account !== undefined && segments.length === 2) {
        return { account, rest: '/' }
    }
    return null
}
