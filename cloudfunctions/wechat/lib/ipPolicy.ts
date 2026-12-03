/**
 * IP 访问控制：两阶段判定、可信来源取值、阶梯封禁、名单读写。
 * 复用约定：阶段一在鉴权之前，只拦「没有携带任何凭据」的请求；阶段二在鉴权之后，只对未通过认证的
 * 请求生效——「已认证流量永不因 IP 被封禁」由流程保证，不依赖例外分支（家庭动态 IP 会被运营商复用）；
 * 来源 IP 的规范化与网关字段探测、实例滑动窗口计数、名单缓存统一复用 cloudbase/middleware，
 * 本模块只保留业务阈值与名单读写。
 * 关键约束：来源只取网关注入字段，**绝不读取 X-Forwarded-For / X-Real-IP**（客户端可伪造，
 * 可让任意地址被封或每请求换 IP 绕过限流）；名单只存 sha256 摘要，不存明文 IP；
 * 自动封禁最长 24 小时，手动封禁默认 7 天且 TTL 必须与 blockedUntil 对齐。
 */
import { getConfig } from './config'
import {
    COLLECTIONS,
    HARD_BLOCK_PAIRING_MS,
    HARD_BLOCK_REPEAT3_MS,
    HARD_BLOCK_REPEAT5_MS,
    HARD_BLOCK_SCAN_MS,
    HARD_BLOCK_SIGNATURE_MS,
    HARD_PAIRING_LIMIT,
    HARD_SIGNATURE_LIMIT,
    IP_HASH_PREFIX,
    LONG_WINDOW_MS,
    MANUAL_BLOCK_MS,
    NAME_CACHE_TTL_MS,
    REPEAT_WINDOW_MS,
    SCAN_LIMIT,
    SHORT_WINDOW_MS,
    SOFT_BLOCK_LONG_MS,
    SOFT_BLOCK_SHORT_MS,
    SOFT_LONG_LIMIT,
    SOFT_SHORT_LIMIT,
} from './constants'
import { ipBlocked, rateLimited } from './errors'
import { MSG } from './messageTexts'
import { getDoc, queryDocs, removeDoc, setDoc } from './repository'
import type { AuthFailureKind, IpGuardRecord, NameEntryDescriptor } from '../types'
import { createTtlCache, createWindowCounter, normalizeIp, resolveClientIp as resolveGatewayClientIp } from '../../../packages/runtime/src/middleware'
import { sha256Hex } from '../../../packages/wechat-auth/src/crypto'

/** 实例内滑动窗口：五套窗口各自独立计数，容量上限与淘汰由中间件统一承担 */
const shortWindow = createWindowCounter()
const longWindow = createWindowCounter()
const failureWindow = createWindowCounter()
const pairingWindow = createWindowCounter()
const repeatWindow = createWindowCounter()

const nameCache = createTtlCache<IpGuardRecord | null>(NAME_CACHE_TTL_MS)

/** 仅供测试重置实例内状态与名单缓存 */
export function resetIpGuard(): void {
    shortWindow.clear()
    longWindow.clear()
    failureWindow.clear()
    pairingWindow.clear()
    repeatWindow.clear()
    nameCache.clear()
}

/** 计算 IP 摘要：带命名空间前缀，只存摘要不存明文 */
export function hashIp(ip: string): string {
    return sha256Hex(`${IP_HASH_PREFIX}${ip}`)
}

/**
 * 解析来源 IP（业务入口）：字段覆盖项取自配置，探测与规范化统一由中间件实现；
 * 只读 requestContext 下的网关字段，不读任何客户端可写的请求头。
 */
export function resolveClientIp(event: unknown): string | null {
    return resolveGatewayClientIp(event, getConfig().clientIpField)
}

/** 收窄名单记录 */
function toIpGuardRecord(raw: Record<string, unknown>, id: string): IpGuardRecord {
    const level = raw['level']
    const strikeCount = raw['strikeCount']
    const blockedUntil = raw['blockedUntil']
    const reason = raw['reason']
    const firstSeenAt = raw['firstSeenAt']
    const lastSeenAt = raw['lastSeenAt']
    const expireAt = raw['expireAt']
    return {
        _id: id,
        level: level === 'allow' ? 'allow' : 'block',
        strikeCount: typeof strikeCount === 'number' ? strikeCount : 0,
        blockedUntil: typeof blockedUntil === 'number' ? blockedUntil : null,
        reason: typeof reason === 'string' ? reason : '',
        firstSeenAt: typeof firstSeenAt === 'number' ? firstSeenAt : 0,
        lastSeenAt: typeof lastSeenAt === 'number' ? lastSeenAt : 0,
        expireAt: typeof expireAt === 'number' ? expireAt : null,
    }
}

/** 读名单记录：30 秒进程内缓存，避免每请求查库；「记录不存在」也会被缓存 */
async function readNameEntry(ipHash: string): Promise<IpGuardRecord | null> {
    const cached = nameCache.read(ipHash)
    if (cached.hit) {
        return cached.fresh
    }
    const raw = await getDoc(COLLECTIONS.ipGuard, ipHash)
    const record = raw === null ? null : toIpGuardRecord(raw, ipHash)
    nameCache.set(ipHash, record)
    return record
}

/** 名单变更后失效缓存，让变更在下一个请求即可见 */
export function invalidateNameCache(ipHash: string): void {
    nameCache.invalidate(ipHash)
}

/** 写入名单记录：保留既有 firstSeenAt，覆盖写后失效缓存 */
async function writeNameEntry(
    ipHash: string,
    entry: Omit<IpGuardRecord, '_id' | 'firstSeenAt'>,
): Promise<void> {
    const existing = await getDoc(COLLECTIONS.ipGuard, ipHash)
    const firstSeenAt = existing === null ? Date.now() : toIpGuardRecord(existing, ipHash).firstSeenAt
    await setDoc(COLLECTIONS.ipGuard, ipHash, { ...entry, firstSeenAt })
    invalidateNameCache(ipHash)
}

/** 该 IP 是否在 allow 白名单（长期有效，优先级最高） */
export async function isAllowListed(ipHash: string): Promise<boolean> {
    const record = await readNameEntry(ipHash)
    return record !== null && record.level === 'allow'
}

/** 处于有效封禁期的记录：blockedUntil 已收窄为非空，调用方可直接做时间运算 */
type ActiveBlock = IpGuardRecord & { readonly blockedUntil: number }

/** 该 IP 是否处于有效封禁期 */
async function readActiveBlock(ipHash: string): Promise<ActiveBlock | null> {
    const record = await readNameEntry(ipHash)
    if (record === null || record.level !== 'block' || record.blockedUntil === null) {
        return null
    }
    if (record.blockedUntil <= Date.now()) {
        return null
    }
    return { ...record, blockedUntil: record.blockedUntil }
}

/** 写入封禁记录：block 必须带 expireAt，最迟 24 小时自动失效 */
async function writeBlock(
    ipHash: string,
    blockedUntil: number,
    reason: string,
    strikeCount: number,
): Promise<void> {
    await writeNameEntry(ipHash, {
        level: 'block',
        strikeCount,
        blockedUntil,
        reason,
        lastSeenAt: Date.now(),
        expireAt: blockedUntil,
    })
}

/**
 * 阶段一：鉴权之前的闸门。
 * allow 白名单最高优先；携带凭据的请求一律进鉴权层，只有「没有任何凭据」的请求才可能被软封。
 * 取不到来源 IP 时按「未知来源」处理，只受频率约束、不写任何名单。
 */
export async function guardBeforeAuth(ip: string | null, hasCredential: boolean): Promise<void> {
    if (ip === null) {
        return
    }
    const ipHash = hashIp(ip)
    if (await isAllowListed(ipHash)) {
        return
    }
    if (hasCredential) {
        return
    }
    const shortCount = shortWindow.bump(ipHash, SHORT_WINDOW_MS)
    const longCount = longWindow.bump(ipHash, LONG_WINDOW_MS)
    if (longCount > SCAN_LIMIT) {
        await writeBlock(ipHash, Date.now() + HARD_BLOCK_SCAN_MS, MSG.ipGuard.scan, longCount)
        throw ipBlocked(Math.ceil(HARD_BLOCK_SCAN_MS / 1000))
    }
    if (shortCount > SOFT_SHORT_LIMIT) {
        await writeBlock(ipHash, Date.now() + SOFT_BLOCK_SHORT_MS, MSG.ipGuard.shortBurst, shortCount)
        throw rateLimited(Math.ceil(SOFT_BLOCK_SHORT_MS / 1000), MSG.ipGuard.rateLimited)
    }
    if (longCount > SOFT_LONG_LIMIT) {
        await writeBlock(ipHash, Date.now() + SOFT_BLOCK_LONG_MS, MSG.ipGuard.longBurst, longCount)
        throw rateLimited(Math.ceil(SOFT_BLOCK_LONG_MS / 1000), MSG.ipGuard.rateLimited)
    }
}

/**
 * 阶段二：鉴权之后，仅对**未通过认证**的请求执行。
 * 命中有效黑名单或达到硬封阈值时抛 403 IP_BLOCKED；否则返回，由调用方抛出原鉴权失败结果。
 * 调用点全部位于鉴权失败路径，因此不再保留 hasCredential 开关——已认证流量根本不会进入本函数。
 */
export async function guardAfterAuthFailure(ip: string | null, kind: AuthFailureKind): Promise<void> {
    if (ip === null) {
        return
    }
    const ipHash = hashIp(ip)
    if (await isAllowListed(ipHash)) {
        return
    }
    const activeBlock = await readActiveBlock(ipHash)
    if (activeBlock !== null) {
        throw ipBlocked(Math.ceil((activeBlock.blockedUntil - Date.now()) / 1000))
    }

    const failureCount = failureWindow.bump(ipHash, LONG_WINDOW_MS)
    if (kind === 'pairing') {
        const pairingCount = pairingWindow.bump(ipHash, LONG_WINDOW_MS)
        if (pairingCount > HARD_PAIRING_LIMIT) {
            await applyHardBlock(ipHash, HARD_BLOCK_PAIRING_MS, MSG.ipGuard.pairingAbuse, pairingCount)
        }
    }
    if (failureCount > HARD_SIGNATURE_LIMIT) {
        await applyHardBlock(ipHash, HARD_BLOCK_SIGNATURE_MS, MSG.ipGuard.signatureAbuse, failureCount)
    }
}

/** 落一次硬封并抛出 403：累犯按 24 小时窗口内第 3 / 第 5 次升级时长 */
async function applyHardBlock(
    ipHash: string,
    baseDurationMs: number,
    reason: string,
    strikeCount: number,
): Promise<never> {
    const repeatCount = repeatWindow.bump(ipHash, REPEAT_WINDOW_MS)
    const duration = repeatDuration(repeatCount, baseDurationMs)
    await writeBlock(ipHash, Date.now() + duration, reason, strikeCount)
    throw ipBlocked(Math.ceil(duration / 1000))
}

/** 累犯升级：24 小时内第 3 次封 6 小时，第 5 次封 24 小时 */
function repeatDuration(repeatCount: number, baseDurationMs: number): number {
    if (repeatCount >= 5) {
        return HARD_BLOCK_REPEAT5_MS
    }
    if (repeatCount >= 3) {
        return HARD_BLOCK_REPEAT3_MS
    }
    return baseDurationMs
}

/** 管理端加入名单：明文 IP 入参，服务端哈希后定位 */
export async function addNameEntry(
    rawIp: string,
    level: 'allow' | 'block',
    durationSeconds: number | null,
    reason: string,
): Promise<void> {
    const ip = normalizeIp(rawIp)
    if (ip === null) {
        throw new Error(MSG.common.ipInvalid)
    }
    const ipHash = hashIp(ip)
    const now = Date.now()
    // 手动封禁默认 7 天，显式时长也压到 7 天上限防误操作；不适用自动封禁的 24 小时误封保护
    const durationMs =
        level === 'block' ? (durationSeconds === null ? MANUAL_BLOCK_MS : Math.min(durationSeconds * 1000, MANUAL_BLOCK_MS)) : null
    await writeNameEntry(ipHash, {
        level,
        strikeCount: 0,
        blockedUntil: durationMs === null ? null : now + durationMs,
        reason,
        lastSeenAt: now,
        // 手动封禁的 TTL 必须覆盖 blockedUntil，否则记录先被清掉，7 天封禁实际只维持到 TTL
        expireAt: durationMs === null ? null : now + durationMs,
    })
}

/** 管理端移除名单：返回是否确实删除了记录 */
export async function removeNameEntry(rawIp: string): Promise<boolean> {
    const ip = normalizeIp(rawIp)
    if (ip === null) {
        throw new Error(MSG.common.ipInvalid)
    }
    const ipHash = hashIp(ip)
    const deleted = await removeDoc(COLLECTIONS.ipGuard, ipHash)
    invalidateNameCache(ipHash)
    return deleted > 0
}

/**
 * 列出封禁与白名单：按 level 过滤，limit + cursor（游标为上次最后一条的 lastSeenAt）。
 * 游标条件下推到数据库，超过单批 200 条的名单也能逐页取完。
 */
export async function listNameEntries(
    level: 'allow' | 'block',
    limit: number,
    cursor: number | null,
): Promise<readonly NameEntryDescriptor[]> {
    const rows = await queryDocs(COLLECTIONS.ipGuard, { level }, {
        limit,
        orderByField: 'lastSeenAt',
        orderDirection: 'desc',
        ...(cursor === null ? {} : { lessThan: { field: 'lastSeenAt', value: cursor } }),
    })
    const result: NameEntryDescriptor[] = []
    for (const row of rows) {
        const id = row['_id']
        if (typeof id !== 'string') {
            continue
        }
        const record = toIpGuardRecord(row, id)
        result.push({
            hashPrefix: id.slice(0, 8),
            level: record.level,
            reason: record.reason,
            blockedUntil: record.blockedUntil,
            lastSeenAt: record.lastSeenAt,
            strikeCount: record.strikeCount,
        })
    }
    return result
}
