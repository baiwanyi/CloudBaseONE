/**
 * 审计服务：记录管理面与代理面的每次调用，并提供按账号分页查询。
 * 复用约定：存储委托 store，保留期取自 constants，文本经 runtime 的 sanitizeText 清洗。
 * 关键约束：主键为 requestId（天然幂等）；不写入令牌、AppSecret、请求体原文与完整 IP 名单；
 * 写入失败由调用方经 runSideEffectSafely 降级，不得阻断响应。
 */
import { AUDIT_RETENTION_MS, WECHAT_COLLECTIONS } from './constants'
import { getStore } from './store'
import { sanitizeText } from '../../../packages/runtime/src/middleware'

/** 审计条目：字段固定，新增字段须同步查询投影 */
export interface AuditEntry {
    readonly requestId: string
    readonly account: string | null
    readonly appid: string | null
    readonly capability: string | null
    readonly method: string
    readonly path: string
    readonly status: number
    readonly errcode: number | null
    readonly durationMs: number
    readonly clientIp: string | null
    readonly keyId: string | null
}

/** 查询入参：账号可选，分页按时间倒序 */
export interface AuditQuery {
    readonly account?: string
    readonly limit: number
    readonly skip: number
}

/** 查询结果：条目与总数 */
export interface AuditPage {
    readonly items: readonly Record<string, unknown>[]
    readonly total: number
}

/** 写入审计：同一 requestId 重复写入返回 false，不覆盖首条 */
export async function writeAudit(entry: AuditEntry): Promise<boolean> {
    const now = Date.now()
    return getStore().insertDoc(WECHAT_COLLECTIONS.auditLogs, entry.requestId, {
        account: entry.account,
        appid: entry.appid,
        capability: entry.capability,
        method: entry.method,
        path: sanitizeText(entry.path, 200),
        status: entry.status,
        errcode: entry.errcode,
        durationMs: Math.max(0, Math.round(entry.durationMs)),
        clientIp: entry.clientIp,
        keyId: entry.keyId,
        createdAt: now,
        expireAt: now + AUDIT_RETENTION_MS,
    })
}

/** 分页查询审计：账号为空时查询全部 */
export async function listAudit(query: AuditQuery): Promise<AuditPage> {
    const store = getStore()
    const condition: Record<string, unknown> = query.account === undefined ? {} : { account: query.account }
    const items = await store.queryDocs(WECHAT_COLLECTIONS.auditLogs, condition, {
        orderByField: 'createdAt',
        orderDirection: 'desc',
        skip: query.skip,
        limit: query.limit,
    })
    const total = await store.countDocs(WECHAT_COLLECTIONS.auditLogs, condition)
    return { items, total }
}
