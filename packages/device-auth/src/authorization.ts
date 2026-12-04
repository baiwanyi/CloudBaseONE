/**
 * 动作与账号授权：默认拒绝的通配符匹配与账号归属判断。
 * 复用约定：纯函数无状态，验签层与其它授权调用点可直接引用；裸 `*` 视为非法配置，不参与匹配。
 * 关键约束：前缀通配支持点分与斜杠两种命名，只匹配 `action === prefix` 或
 * `action.startsWith(prefix + '.')` / `action.startsWith(prefix + '/')`，避免子串越权；
 * 账号白名单非空时不接受缺省账号，空前缀通配与空动作一律拒绝；自管理动作仅放行显式枚举项。
 */

import { SELF_SERVICE_ACTIONS } from './constants'

/** 自管理动作集合：由共享枚举构造，避免与路由声明漂移 */
const selfServiceActionSet: ReadonlySet<string> = new Set(Object.values(SELF_SERVICE_ACTIONS))

/** 判断动作是否在允许列表中 */
export function isActionAllowed(patterns: readonly string[], action: string): boolean {
    if (action.length === 0) return false
    if (selfServiceActionSet.has(action)) return true
    for (const pattern of patterns) {
        if (pattern === '*' || pattern.length === 0) continue
        if (pattern.endsWith('.*') || pattern.endsWith('/*')) {
            const prefix = pattern.slice(0, -2)
            if (prefix.length === 0) continue
            if (action === prefix || action.startsWith(`${prefix}.`) || action.startsWith(`${prefix}/`)) return true
            continue
        }
        if (pattern === action) return true
    }
    return false
}

/** 客户端动作范围是否含裸 *（非法配置） */
export function hasIllegalWildcard(actions: readonly string[]): boolean {
    return actions.includes('*')
}

/** 账号是否在客户端允许列表内：白名单为空才表示不限账号 */
export function isAccountAllowed(accounts: readonly string[], account: string | null): boolean {
    if (accounts.length === 0) return true
    return account !== null && accounts.includes(account)
}
