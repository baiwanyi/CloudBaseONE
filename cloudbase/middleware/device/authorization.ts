/**
 * 动作与账号授权：默认拒绝的通配符匹配与账号归属判断。
 * 复用约定：纯函数无状态，验签层与其它授权调用点可直接引用；裸 `*` 视为非法配置，不参与匹配。
 * 关键约束：前缀通配只匹配 `action === prefix` 或 `action.startsWith(prefix + '.')`，避免子串越权。
 */

/** 判断动作是否在允许列表中 */
export function isActionAllowed(patterns: readonly string[], action: string): boolean {
    for (const pattern of patterns) {
        if (pattern === '*') continue
        if (pattern.endsWith('.*')) {
            const prefix = pattern.slice(0, -2)
            if (action === prefix || action.startsWith(`${prefix}.`)) return true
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

/** 账号是否在客户端允许列表内；account 为 null 表示不限账号 */
export function isAccountAllowed(accounts: readonly string[], account: string | null): boolean {
    return account === null || accounts.includes(account)
}
