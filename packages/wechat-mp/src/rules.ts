/**
 * 关键字回复匹配：按「精确 → 最长前缀 → 最长包含」顺序选规则，同级按 priority 升序。
 * 复用约定：只接收已启用的规则集合，不访问存储；规则形状由 types 定义。
 * 关键约束：不支持正则匹配（规避 ReDoS）；空关键词不参与匹配，避免命中全部消息。
 */
import type { ReplyRule } from './types'

/** 优先级比较：数值小者优先，相同则按 id 稳定排序 */
function byPriority(left: ReplyRule, right: ReplyRule): number {
    if (left.priority !== right.priority) return left.priority - right.priority
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

/** 关键词长度降序，长度相同再按 priority */
function byKeywordLength(left: ReplyRule, right: ReplyRule): number {
    if (left.keyword.length !== right.keyword.length) return right.keyword.length - left.keyword.length
    return byPriority(left, right)
}

/** 匹配关键字回复：无可用规则或未命中返回 null */
export function matchReplyRule(rules: readonly ReplyRule[], content: string): ReplyRule | null {
    let exact: ReplyRule | null = null
    let prefix: ReplyRule | null = null
    let contains: ReplyRule | null = null
    for (const rule of rules) {
        if (!rule.enabled || rule.keyword.length === 0) continue
        if (rule.matchType === 'exact' && rule.keyword === content) {
            if (exact === null || byPriority(rule, exact) < 0) exact = rule
            continue
        }
        if (rule.matchType === 'prefix' && content.startsWith(rule.keyword)) {
            if (prefix === null || byKeywordLength(rule, prefix) < 0) prefix = rule
            continue
        }
        if (rule.matchType === 'contains' && content.includes(rule.keyword)) {
            if (contains === null || byKeywordLength(rule, contains) < 0) contains = rule
        }
    }
    return exact ?? prefix ?? contains
}
