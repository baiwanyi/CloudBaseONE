/**
 * 来源准入规则存储与匹配：把可编辑的 IP/网段规则从集合读入实例缓存，并在入口判定来源是否放行。
 * 复用约定：读写复用 lib/store 的 CloudbaseStore 原语，配置单与规则项共用 CLOUDBASE_COLLECTIONS.accessRules；
 * 地址规范化与 HMAC 摘要复用 middleware 的 normalizeIp / sha256Hex，索引键取规范化值的摘要。
 * 关键约束：白名单模式只放行命中项、黑名单模式只拒绝命中项；规则读取失败一律 fail-open 放行，
 * 避免数据库抖动把合法用户锁在门外；规则值只存规范化 IP 或 CIDR，不存任何客户端可控原文。
 */
import { ACCESS_CONTROL_CONFIG_ID, CLOUDBASE_COLLECTIONS } from './constants'
import { getStore } from './store'
import { createTtlCache, normalizeIp, sha256Hex } from '../../../packages/runtime/src/middleware'

/** 准入模式：白名单只放行命中项，黑名单只拒绝命中项 */
export type AccessMode = 'whitelist' | 'blacklist'

/** 单条准入规则 */
export interface AccessRule {
    readonly value: string
    readonly priority: number
    readonly enabled: boolean
    readonly updatedAt: number
}

/** 准入配置与规则快照 */
export interface AccessSnapshot {
    readonly enabled: boolean
    readonly mode: AccessMode
    readonly rules: readonly AccessRule[]
}

/** 缓存键固定：配置与规则整包缓存，变更时主动失效 */
const SNAPSHOT_CACHE_KEY = 'access-control:snapshot'
/** 快照缓存 60 秒：变更通过 API 主动失效，TTL 仅兜住跨实例滞后 */
const SNAPSHOT_TTL_MS = 60_000
/** 单次读取的规则上限：防止异常数据撑爆实例内存 */
const MAX_RULES = 1000

const snapshotCache = createTtlCache<AccessSnapshot>(SNAPSHOT_TTL_MS)

/** 默认快照：未配置时关闭准入，全部放行 */
function defaultSnapshot(): AccessSnapshot {
    return { enabled: false, mode: 'blacklist', rules: [] }
}

/** 把文档收窄为规则项，字段缺失或类型错误时跳过 */
function toAccessRule(raw: Record<string, unknown>): AccessRule | null {
    const value = raw['value']
    const priority = raw['priority']
    const enabled = raw['enabled']
    const updatedAt = raw['updatedAt']
    if (
        typeof value !== 'string' ||
        typeof priority !== 'number' ||
        !Number.isFinite(priority) ||
        typeof enabled !== 'boolean' ||
        typeof updatedAt !== 'number'
    ) {
        return null
    }
    return { value, priority, enabled, updatedAt }
}

/** 读取配置单：缺失或字段非法时返回关闭状态 */
async function readConfig(): Promise<Pick<AccessSnapshot, 'enabled' | 'mode'>> {
    const raw = await getStore().getDoc(CLOUDBASE_COLLECTIONS.accessRules, ACCESS_CONTROL_CONFIG_ID)
    if (raw === null || raw['enabled'] !== true || (raw['mode'] !== 'whitelist' && raw['mode'] !== 'blacklist')) {
        return { enabled: false, mode: 'blacklist' }
    }
    return { enabled: true, mode: raw['mode'] }
}

/**
 * 读取准入快照：缓存新鲜时直接返回；回源失败时沿用 stale，连 stale 都没有则关闭准入。
 * fail-open 是刻意设计——准入规则属于防护增强，不能因数据库抖动变成全站不可用。
 */
export async function readAccessSnapshot(): Promise<AccessSnapshot> {
    const cached = snapshotCache.read(SNAPSHOT_CACHE_KEY)
    if (cached.fresh !== null) return cached.fresh
    try {
        const config = await readConfig()
        const docs = await getStore().queryDocs(
            CLOUDBASE_COLLECTIONS.accessRules,
            { kind: 'rule', enabled: true },
            { orderByField: 'priority', orderDirection: 'asc', limit: MAX_RULES },
        )
        const rules: AccessRule[] = []
        for (const doc of docs) {
            const rule = toAccessRule(doc)
            if (rule !== null) rules.push(rule)
        }
        const snapshot: AccessSnapshot = { ...config, rules }
        snapshotCache.set(SNAPSHOT_CACHE_KEY, snapshot)
        return snapshot
    } catch {
        if (cached.stale !== null) return cached.stale
        return defaultSnapshot()
    }
}

/** 使快照缓存失效：管理端每次写入或删除规则后调用 */
export function invalidateAccessSnapshot(): void {
    snapshotCache.invalidate(SNAPSHOT_CACHE_KEY)
}

/** 判断一条规则是否命中来源 IP：支持精确地址与 IPv4 CIDR，IPv6 仅支持精确地址 */
function matchesRule(rule: AccessRule, clientIp: string): boolean {
    const slash = rule.value.indexOf('/')
    if (slash < 0) {
        return normalizeIp(rule.value) === clientIp
    }
    const network = normalizeIp(rule.value.slice(0, slash))
    const prefixText = rule.value.slice(slash + 1)
    if (
        network === null ||
        network.includes(':') ||
        clientIp.includes(':') ||
        !/^\d{1,2}$/u.test(prefixText)
    ) {
        return false
    }
    const prefix = Number(prefixText)
    if (prefix > 32) return false
    const toInt = (ip: string): number => ip.split('.').reduce((acc, part) => (acc * 256) + Number(part), 0) >>> 0
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
    return (toInt(clientIp) & mask) === (toInt(network) & mask)
}

/** 判定来源是否放行：关闭准入时放行；白名单模式下来源缺失按 fail-closed 拒绝，黑名单命中拒绝 */
export function isSourceAllowed(snapshot: AccessSnapshot, clientIp: string | null): boolean {
    if (!snapshot.enabled) return true
    if (clientIp === null || clientIp.length === 0) return snapshot.mode === 'blacklist'
    const isMatched = snapshot.rules.some((rule) => rule.enabled && matchesRule(rule, clientIp))
    return snapshot.mode === 'whitelist' ? isMatched : !isMatched
}

/** 校验并规范化规则值：接受 IP 或 IPv4 CIDR，非法值返回 null */
export function normalizeRuleValue(raw: string): string | null {
    const value = raw.trim()
    if (value.length === 0) return null
    const slash = value.indexOf('/')
    if (slash < 0) {
        return normalizeIp(value)
    }
    const network = normalizeIp(value.slice(0, slash))
    const prefixText = value.slice(slash + 1)
    if (network === null || network.includes(':') || !/^\d{1,2}$/u.test(prefixText)) return null
    const prefix = Number(prefixText)
    if (prefix > 32) return null
    return `${network}/${prefix}`
}

/** 规则文档主键：取规范化值的摘要，CloudBase 文档 ID 不允许冒号与部分标点 */
function ruleId(value: string): string {
    return `access-rule-${sha256Hex(value)}`
}

/** 写入或更新规则：同值重复写入只更新时间，不产生重复文档 */
export async function setAccessRule(value: string, priority: number, enabled: boolean): Promise<void> {
    await getStore().setDoc(CLOUDBASE_COLLECTIONS.accessRules, ruleId(value), {
        kind: 'rule',
        value,
        priority,
        enabled,
        updatedAt: Date.now(),
    })
    invalidateAccessSnapshot()
}

/** 删除规则：按规范化值定位文档 */
export async function deleteAccessRule(value: string): Promise<number> {
    const removed = await getStore().removeDoc(CLOUDBASE_COLLECTIONS.accessRules, ruleId(value))
    invalidateAccessSnapshot()
    return removed
}

/** 切换准入配置：开关与模式同时写入 */
export async function setAccessConfig(enabled: boolean, mode: AccessMode): Promise<void> {
    await getStore().setDoc(CLOUDBASE_COLLECTIONS.accessRules, ACCESS_CONTROL_CONFIG_ID, {
        enabled,
        mode,
        updatedAt: Date.now(),
    })
    invalidateAccessSnapshot()
}

/** 列出全部规则：管理端回显，按优先级升序 */
export async function listAccessRules(): Promise<readonly AccessRule[]> {
    const docs = await getStore().queryDocs(
        CLOUDBASE_COLLECTIONS.accessRules,
        { kind: 'rule' },
        { orderByField: 'priority', orderDirection: 'asc', limit: MAX_RULES },
    )
    const rules: AccessRule[] = []
    for (const doc of docs) {
        const rule = toAccessRule(doc)
        if (rule !== null) rules.push(rule)
    }
    return rules
}

/** 读取当前配置：管理端回显开关与模式 */
export async function getAccessConfig(): Promise<Pick<AccessSnapshot, 'enabled' | 'mode'>> {
    return readConfig()
}
