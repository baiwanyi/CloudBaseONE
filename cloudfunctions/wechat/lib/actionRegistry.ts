/**
 * 公众号动作表的函数侧出口：静态白名单与自省查询复用共享层，本文件只保留依赖环境配置的 URL 构造。
 * 复用约定：动作定义、ActionRule / ActionDescriptor 类型与查询函数从 packages/runtime 的共享动作表
 * 原样转出，调用方无需感知迁移；上游基址由本函数配置注入，避免共享层读取环境变量。
 * 关键约束：不接受客户端传入 path 或 host（否则平台退化为任意地址代理）；access_token 由服务端
 * 覆盖写入，客户端即便在 query 里传了也会被白名单丢弃。
 */
import { getConfig } from './config'
import type { ActionRule } from '../../../packages/runtime/src/shared/action-registry'
import {
    ACTIONS,
    countActions,
    isKnownAction,
    listActions,
    resolveAction,
} from '../../../packages/runtime/src/shared/action-registry'

export type { ActionDescriptor, ActionName, ActionRule } from '../../../packages/runtime/src/shared/action-registry'
export { ACTIONS, countActions, isKnownAction, listActions, resolveAction }

/**
 * 拼接上游 URL：基址只取自配置，路径只来自动作表，客户端无法影响二者。
 * access_token 由服务端覆盖写入，客户端即便在 query 里传了也会被丢弃（不在白名单内）。
 */
export function buildUpstreamUrl(action: ActionRule, token: string | null, clientQuery: Record<string, string>): string {
    const params = new URLSearchParams()
    if (action.auth === 'token' && token !== null) {
        params.set('access_token', token)
    }
    for (const key of action.query) {
        const value = clientQuery[key]
        if (value !== undefined) {
            params.set(key, value)
        }
    }
    const base = `${getConfig().wechatApiOrigin}${action.path}`
    return params.size > 0 ? `${base}?${params.toString()}` : base
}
