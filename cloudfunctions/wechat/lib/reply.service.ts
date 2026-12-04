/**
 * 关键字回复服务：规则的增删改查、载荷校验与消息匹配。
 * 复用约定：匹配算法来自 wechat-mp 的 matchReplyRule；存储委托 store，保留期无限制（由管理端维护）。
 * 关键约束：只接受 exact / prefix / contains 三种匹配；回复载荷按类型校验，非法规则拒绝入库；
 * 规则文档按账号隔离，跨账号不可见。
 */
import { WECHAT_COLLECTIONS } from './constants'
import { MESSAGES } from './messages'
import { readDocString } from './record-fields'
import { WechatRequestError } from './response'
import { getStore } from './store'
import { matchReplyRule, type NewsArticle, type ReplyMatchType, type ReplyRule, type ReplySpec } from '../../../packages/wechat-mp/src'

/** 支持的匹配方式 */
const MATCH_TYPES: readonly ReplyMatchType[] = ['exact', 'prefix', 'contains']

/** 支持的回复类型 */
const REPLY_TYPES = ['text', 'image', 'voice', 'video', 'music', 'news', 'transfer_customer_service'] as const

/** 回复类型联合 */
type ReplyType = typeof REPLY_TYPES[number]

/** 规则写入入参 */
export interface ReplyRuleInput {
    readonly matchType: string
    readonly keyword: string
    readonly replyType: string
    readonly payload: Record<string, unknown>
    readonly priority?: number
    readonly enabled?: boolean
}

/** 规则局部更新入参 */
export interface ReplyRulePatch {
    readonly priority?: number
    readonly enabled?: boolean
}

/** 判断取值是否在允许集合内 */
function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
    return typeof value === 'string' && (allowed as readonly string[]).includes(value)
}

/** 校验图文条目数组 */
function toArticles(value: unknown): ReplySpec | null {
    if (!Array.isArray(value)) return null
    const articles: NewsArticle[] = []
    for (const item of value) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) return null
        const record = item as Record<string, unknown>
        const title = readDocString(record, 'title')
        const url = readDocString(record, 'url')
        if (title.length === 0 || url.length === 0) return null
        articles.push({
            title,
            url,
            ...(typeof record['description'] === 'string' ? { description: record['description'] } : {}),
            ...(typeof record['picUrl'] === 'string' ? { picUrl: record['picUrl'] } : {}),
        })
    }
    return articles.length === 0 ? null : { type: 'news', articles }
}

/** 把回复类型与载荷组装为回复声明：任一字段缺失返回 null */
export function toReplySpec(replyType: string, payload: Record<string, unknown>): ReplySpec | null {
    if (!isOneOf(replyType, REPLY_TYPES)) return null
    if (replyType === 'text') {
        const content = readDocString(payload, 'content')
        return content.length === 0 ? null : { type: 'text', content }
    }
    if (replyType === 'news') return toArticles(payload['articles'])
    if (replyType === 'transfer_customer_service') return { type: 'transfer_customer_service' }
    const mediaId = readDocString(payload, 'mediaId')
    if (mediaId.length === 0) return null
    if (replyType === 'image') return { type: 'image', mediaId }
    if (replyType === 'voice') return { type: 'voice', mediaId }
    if (replyType === 'video') {
        return {
            type: 'video',
            mediaId,
            ...(typeof payload['title'] === 'string' ? { title: payload['title'] } : {}),
            ...(typeof payload['description'] === 'string' ? { description: payload['description'] } : {}),
        }
    }
    const musicUrl = readDocString(payload, 'musicUrl')
    if (musicUrl.length === 0) return null
    return {
        type: 'music',
        musicUrl,
        ...(typeof payload['title'] === 'string' ? { title: payload['title'] } : {}),
        ...(typeof payload['description'] === 'string' ? { description: payload['description'] } : {}),
        ...(typeof payload['hqMusicUrl'] === 'string' ? { hqMusicUrl: payload['hqMusicUrl'] } : {}),
        ...(typeof payload['thumbMediaId'] === 'string' ? { thumbMediaId: payload['thumbMediaId'] } : {}),
    }
}

/** 规则文档转匹配结构：非法文档跳过 */
function toReplyRule(account: string, raw: Record<string, unknown>): ReplyRule | null {
    const id = readDocString(raw, '_id')
    const matchType = raw['matchType']
    const replyType = raw['replyType']
    const keyword = readDocString(raw, 'keyword')
    const payloadRaw = raw['payload']
    if (id.length === 0 || keyword.length === 0 || !isOneOf(matchType, MATCH_TYPES)) return null
    if (typeof payloadRaw !== 'object' || payloadRaw === null || Array.isArray(payloadRaw)) return null
    const reply = toReplySpec(String(replyType), payloadRaw as Record<string, unknown>)
    if (reply === null) return null
    return {
        id,
        account,
        matchType,
        keyword,
        reply,
        priority: typeof raw['priority'] === 'number' && Number.isFinite(raw['priority']) ? raw['priority'] : 100,
        enabled: raw['enabled'] !== false,
    }
}

/** 读取账号下全部启用规则 */
export async function listActiveRules(account: string): Promise<readonly ReplyRule[]> {
    const docs = await getStore().queryDocs(WECHAT_COLLECTIONS.replies, { account }, { limit: 200 })
    return docs
        .map((doc) => toReplyRule(account, doc))
        .filter((rule): rule is ReplyRule => rule !== null && rule.enabled)
}

/** 读取规则列表：含停用规则，供管理端展示 */
export async function listRules(account: string | undefined): Promise<readonly Record<string, unknown>[]> {
    const condition: Record<string, unknown> = account === undefined ? {} : { account }
    return getStore().queryDocs(WECHAT_COLLECTIONS.replies, condition, {
        orderByField: 'priority',
        orderDirection: 'asc',
        limit: 200,
    })
}

/** 校验规则入参并返回归一结果 */
function normalizeInput(input: ReplyRuleInput): { matchType: ReplyMatchType; keyword: string; replyType: ReplyType; payload: Record<string, unknown> } {
    if (!isOneOf(input.matchType, MATCH_TYPES)) {
        throw new WechatRequestError(400, 'REPLY_INVALID', '匹配方式只能是 exact / prefix / contains')
    }
    if (input.keyword.length === 0 || input.keyword.length > 64) {
        throw new WechatRequestError(400, 'REPLY_INVALID', '关键词长度必须为 1–64 个字符')
    }
    if (!isOneOf(input.replyType, REPLY_TYPES)) {
        throw new WechatRequestError(400, 'REPLY_INVALID', '回复类型不合法')
    }
    if (toReplySpec(input.replyType, input.payload) === null) {
        throw new WechatRequestError(400, 'REPLY_INVALID', MESSAGES.replyRuleInvalid)
    }
    return { matchType: input.matchType, keyword: input.keyword, replyType: input.replyType, payload: input.payload }
}

/** 新增规则：主键由账号与随机后缀组成，避免跨账号冲突 */
export async function saveRule(account: string, input: ReplyRuleInput): Promise<Record<string, unknown>> {
    const normalized = normalizeInput(input)
    const id = `${account}_reply_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    const now = Date.now()
    const doc: Record<string, unknown> = {
        account,
        matchType: normalized.matchType,
        keyword: normalized.keyword,
        replyType: normalized.replyType,
        payload: normalized.payload,
        priority: typeof input.priority === 'number' && Number.isFinite(input.priority) ? input.priority : 100,
        enabled: input.enabled !== false,
        createdAt: now,
        updatedAt: now,
    }
    const isInserted = await getStore().insertDoc(WECHAT_COLLECTIONS.replies, id, doc)
    if (!isInserted) throw new WechatRequestError(409, 'REPLY_EXISTS', '规则已存在')
    return { _id: id, ...doc }
}

/** 局部更新规则：只允许改优先级与启停 */
export async function updateRule(account: string, id: string, patch: ReplyRulePatch): Promise<Record<string, unknown>> {
    const store = getStore()
    const existing = await store.getDoc(WECHAT_COLLECTIONS.replies, id)
    if (existing === null || readDocString(existing, 'account') !== account) {
        throw new WechatRequestError(404, 'REPLY_NOT_FOUND', '关键字规则不存在')
    }
    const fields: Record<string, unknown> = { updatedAt: Date.now() }
    if (patch.priority !== undefined) {
        if (!Number.isFinite(patch.priority)) throw new WechatRequestError(400, 'REPLY_INVALID', '优先级必须是数字')
        fields['priority'] = patch.priority
    }
    if (patch.enabled !== undefined) fields['enabled'] = patch.enabled
    await store.updateDoc(WECHAT_COLLECTIONS.replies, id, fields)
    return { ...existing, ...fields }
}

/** 删除规则：校验账号归属 */
export async function removeRule(account: string, id: string): Promise<boolean> {
    const store = getStore()
    const existing = await store.getDoc(WECHAT_COLLECTIONS.replies, id)
    if (existing === null || readDocString(existing, 'account') !== account) return false
    return (await store.removeDoc(WECHAT_COLLECTIONS.replies, id)) > 0
}

/** 匹配文本消息的回复：无命中返回 null */
export async function matchReply(account: string, content: string): Promise<ReplyRule | null> {
    const rules = await listActiveRules(account)
    return matchReplyRule(rules, content)
}
