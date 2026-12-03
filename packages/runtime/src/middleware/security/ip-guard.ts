/**
 * 通用 IP 访问控制闸门：来源摘要、名单缓存、两阶段判定与阶梯封禁。
 * 复用约定：本模块只实现与业务无关的机制——滑动窗口、TTL 缓存、封禁状态机与名单 CRUD；
 * 存储访问、错误构造、阈值与文案由调用方注入，故不依赖任何 SDK、环境变量或业务目录。
 * 关键约束：名单只存地址摘要不存明文；摘要命名空间由调用方给定；来源地址必须由调用方从
 * 网关注入字段解析，绝不读取客户端可写请求头；封禁时长上限由注入阈值约束。
 */

import { sha256Hex } from './crypto'
import { createWindowCounter } from './window-counter'
import type { CloudFunctionRequest, RequestScopeBase } from '../http/types'
import type { HttpGuard } from '../middleware-chain'
import { createTtlCache } from '../cache/ttl-cache'
import { normalizeIp } from '../http/ip'

/** 名单级别 */
export type IpListLevel = 'allow' | 'block'

/** 失败类别：决定套用哪一档硬封阈值 */
export type IpFailureKind = 'signature' | 'pairing'

/** 名单条目：与存储解耦的最小结构 */
export interface IpListEntry {
    readonly level: IpListLevel
    readonly strikeCount: number
    readonly blockedUntil: number | null
    readonly reason: string
    readonly firstSeenAt: number
    readonly lastSeenAt: number
    readonly expireAt: number | null
}

/** 名单列表项：只回摘要前缀，不回完整摘要与明文 */
export interface IpListDescriptor {
    readonly hashPrefix: string
    readonly level: IpListLevel
    readonly reason: string
    readonly blockedUntil: number | null
    readonly lastSeenAt: number
    readonly strikeCount: number
}

/** 查询选项：与业务存储适配器的查询契约对齐 */
export interface IpQueryOptions {
    readonly limit: number
    readonly orderByField?: string
    readonly orderDirection?: 'asc' | 'desc'
    readonly lessThan?: { readonly field: string; readonly value: number }
}

/** 名单存储适配器：由业务注入，中间件不依赖具体数据库驱动 */
export interface IpListStore {
    readonly get: (id: string) => Promise<Record<string, unknown> | null>
    readonly set: (id: string, value: Record<string, unknown>) => Promise<void>
    readonly remove: (id: string) => Promise<number>
    readonly query: (condition: Record<string, unknown>, options: IpQueryOptions) => Promise<readonly Record<string, unknown>[]>
}

/** 错误构造器：由业务注入以匹配自身错误体系 */
export interface IpGuardErrorFactory {
    readonly blocked: (retryAfterSeconds: number) => Error
    readonly limited: (retryAfterSeconds: number, message: string) => Error
    readonly invalidIp: () => Error
}

/** 封禁原因文案：由业务注入 */
export interface IpGuardReasons {
    readonly scan: string
    readonly shortBurst: string
    readonly longBurst: string
    readonly rateLimited: string
    readonly pairingAbuse: string
    readonly signatureAbuse: string
}

/** 闸门阈值与时长：全部由业务注入，中间件不设业务默认值 */
export interface IpGuardThresholds {
    readonly shortWindowMs: number
    readonly longWindowMs: number
    readonly repeatWindowMs: number
    readonly scanLimit: number
    readonly softShortLimit: number
    readonly softLongLimit: number
    readonly hardSignatureLimit: number
    readonly hardPairingLimit: number
    readonly hardBlockScanMs: number
    readonly softBlockShortMs: number
    readonly softBlockLongMs: number
    readonly hardBlockSignatureMs: number
    readonly hardBlockPairingMs: number
    readonly hardBlockRepeat3Ms: number
    readonly hardBlockRepeat5Ms: number
    readonly manualBlockMs: number
    readonly cacheTtlMs: number
    readonly hashPrefix: string
}

/** 闸门工厂选项 */
export interface IpGuardOptions {
    readonly store: IpListStore
    readonly errors: IpGuardErrorFactory
    readonly reasons: IpGuardReasons
    readonly thresholds: IpGuardThresholds
    /** 摘要算法：缺省使用中间件 sha256Hex，业务可注入等价实现以保持历史口径 */
    readonly hash?: (value: string) => string
}

/** IP 入口守卫选项：闸门实例由业务构建并注入，凭据判定口径由业务给出 */
export interface IpGuardHttpGuardOptions {
    readonly guard: IpGuard
    readonly hasCredential: (request: CloudFunctionRequest) => boolean
}

/** 通用 IP 闸门能力 */
export interface IpGuard {
    readonly hashIp: (ip: string) => string
    readonly isAllowListed: (ipHash: string) => Promise<boolean>
    readonly guardBeforeAuth: (ip: string | null, hasCredential: boolean) => Promise<void>
    readonly guardAfterAuthFailure: (ip: string | null, kind: IpFailureKind) => Promise<void>
    readonly addNameEntry: (rawIp: string, level: IpListLevel, durationSeconds: number | null, reason: string) => Promise<void>
    readonly removeNameEntry: (rawIp: string) => Promise<boolean>
    readonly listNameEntries: (level: IpListLevel, limit: number, cursor: number | null) => Promise<readonly IpListDescriptor[]>
    readonly invalidateNameCache: (ipHash: string) => void
    readonly reset: () => void
}

/** 收窄存储记录：未知字段回落为安全默认值，不把脏值带进判定 */
function toEntry(raw: Record<string, unknown>, id: string): IpListEntry & { readonly _id: string } {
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

/** 创建 IP 闸门：所有窗口与缓存随实例隔离，reset 仅供测试清空实例内状态 */
export function createIpGuard(options: IpGuardOptions): IpGuard {
    const { store, errors, reasons, thresholds } = options
    const hash = options.hash ?? sha256Hex
    const shortWindow = createWindowCounter()
    const longWindow = createWindowCounter()
    const failureWindow = createWindowCounter()
    const pairingWindow = createWindowCounter()
    const repeatWindow = createWindowCounter()
    const nameCache = createTtlCache<IpListEntry | null>(thresholds.cacheTtlMs)

    function hashIp(ip: string): string {
        return hash(`${thresholds.hashPrefix}${ip}`)
    }

    async function readEntry(ipHash: string): Promise<IpListEntry | null> {
        const cached = nameCache.read(ipHash)
        if (cached.hit) {
            return cached.fresh
        }
        const raw = await store.get(ipHash)
        const entry = raw === null ? null : toEntry(raw, ipHash)
        nameCache.set(ipHash, entry)
        return entry
    }

    function invalidateNameCache(ipHash: string): void {
        nameCache.invalidate(ipHash)
    }

    async function writeEntry(ipHash: string, entry: Omit<IpListEntry, '_id' | 'firstSeenAt'>): Promise<void> {
        const existing = await store.get(ipHash)
        const firstSeenAt = existing === null ? Date.now() : toEntry(existing, ipHash).firstSeenAt
        await store.set(ipHash, { ...entry, firstSeenAt })
        invalidateNameCache(ipHash)
    }

    async function isAllowListed(ipHash: string): Promise<boolean> {
        const entry = await readEntry(ipHash)
        return entry !== null && entry.level === 'allow'
    }

    async function writeBlock(ipHash: string, blockedUntil: number, reason: string, strikeCount: number): Promise<void> {
        await writeEntry(ipHash, {
            level: 'block',
            strikeCount,
            blockedUntil,
            reason,
            lastSeenAt: Date.now(),
            expireAt: blockedUntil,
        })
    }

    async function applyHardBlock(ipHash: string, baseMs: number, reason: string, strikeCount: number): Promise<never> {
        const repeatCount = repeatWindow.bump(ipHash, thresholds.repeatWindowMs)
        let duration = baseMs
        if (repeatCount >= 5) {
            duration = thresholds.hardBlockRepeat5Ms
        } else if (repeatCount >= 3) {
            duration = thresholds.hardBlockRepeat3Ms
        }
        await writeBlock(ipHash, Date.now() + duration, reason, strikeCount)
        throw errors.blocked(Math.ceil(duration / 1000))
    }

    async function guardBeforeAuth(ip: string | null, hasCredential: boolean): Promise<void> {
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
        const shortCount = shortWindow.bump(ipHash, thresholds.shortWindowMs)
        const longCount = longWindow.bump(ipHash, thresholds.longWindowMs)
        if (longCount > thresholds.scanLimit) {
            await writeBlock(ipHash, Date.now() + thresholds.hardBlockScanMs, reasons.scan, longCount)
            throw errors.blocked(Math.ceil(thresholds.hardBlockScanMs / 1000))
        }
        if (shortCount > thresholds.softShortLimit) {
            await writeBlock(ipHash, Date.now() + thresholds.softBlockShortMs, reasons.shortBurst, shortCount)
            throw errors.limited(Math.ceil(thresholds.softBlockShortMs / 1000), reasons.rateLimited)
        }
        if (longCount > thresholds.softLongLimit) {
            await writeBlock(ipHash, Date.now() + thresholds.softBlockLongMs, reasons.longBurst, longCount)
            throw errors.limited(Math.ceil(thresholds.softBlockLongMs / 1000), reasons.rateLimited)
        }
    }

    async function guardAfterAuthFailure(ip: string | null, kind: IpFailureKind): Promise<void> {
        if (ip === null) {
            return
        }
        const ipHash = hashIp(ip)
        if (await isAllowListed(ipHash)) {
            return
        }
        const entry = await readEntry(ipHash)
        if (entry !== null && entry.level === 'block' && entry.blockedUntil !== null && entry.blockedUntil > Date.now()) {
            throw errors.blocked(Math.ceil((entry.blockedUntil - Date.now()) / 1000))
        }
        const failureCount = failureWindow.bump(ipHash, thresholds.longWindowMs)
        if (kind === 'pairing') {
            const pairingCount = pairingWindow.bump(ipHash, thresholds.longWindowMs)
            if (pairingCount > thresholds.hardPairingLimit) {
                await applyHardBlock(ipHash, thresholds.hardBlockPairingMs, reasons.pairingAbuse, pairingCount)
            }
        }
        if (failureCount > thresholds.hardSignatureLimit) {
            await applyHardBlock(ipHash, thresholds.hardBlockSignatureMs, reasons.signatureAbuse, failureCount)
        }
    }

    async function addNameEntry(
        rawIp: string,
        level: IpListLevel,
        durationSeconds: number | null,
        reason: string,
    ): Promise<void> {
        const ip = normalizeIp(rawIp)
        if (ip === null) {
            throw errors.invalidIp()
        }
        const ipHash = hashIp(ip)
        const now = Date.now()
        const durationMs =
            level === 'block'
                ? durationSeconds === null
                    ? thresholds.manualBlockMs
                    : Math.min(durationSeconds * 1000, thresholds.manualBlockMs)
                : null
        await writeEntry(ipHash, {
            level,
            strikeCount: 0,
            blockedUntil: durationMs === null ? null : now + durationMs,
            reason,
            lastSeenAt: now,
            expireAt: durationMs === null ? null : now + durationMs,
        })
    }

    async function removeNameEntry(rawIp: string): Promise<boolean> {
        const ip = normalizeIp(rawIp)
        if (ip === null) {
            throw errors.invalidIp()
        }
        const ipHash = hashIp(ip)
        const removed = await store.remove(ipHash)
        invalidateNameCache(ipHash)
        return removed > 0
    }

    async function listNameEntries(
        level: IpListLevel,
        limit: number,
        cursor: number | null,
    ): Promise<readonly IpListDescriptor[]> {
        const rows = await store.query(
            { level },
            {
                limit,
                orderByField: 'lastSeenAt',
                orderDirection: 'desc',
                ...(cursor === null ? {} : { lessThan: { field: 'lastSeenAt', value: cursor } }),
            },
        )
        const result: IpListDescriptor[] = []
        for (const row of rows) {
            const id = row['_id']
            if (typeof id !== 'string') {
                continue
            }
            const entry = toEntry(row, id)
            result.push({
                hashPrefix: id.slice(0, 8),
                level: entry.level,
                reason: entry.reason,
                blockedUntil: entry.blockedUntil,
                lastSeenAt: entry.lastSeenAt,
                strikeCount: entry.strikeCount,
            })
        }
        return result
    }

    return {
        hashIp,
        isAllowListed,
        guardBeforeAuth,
        guardAfterAuthFailure,
        addNameEntry,
        removeNameEntry,
        listNameEntries,
        invalidateNameCache,
        reset: (): void => {
            shortWindow.clear()
            longWindow.clear()
            failureWindow.clear()
            pairingWindow.clear()
            repeatWindow.clear()
            nameCache.clear()
        },
    }
}

/**
 * 把闸门前置判定包装成标准入口守卫：从作用域取来源 IP，凭据判定交给注入函数。
 * 守卫链已在分发前解析并回填 scope.clientIp，此处只做判定，不再重复解析请求事件。
 */
export function createIpGuardHttpGuard<TScope extends RequestScopeBase>(
    options: IpGuardHttpGuardOptions,
): HttpGuard<TScope> {
    return async (_request, scope): Promise<void> => {
        await options.guard.guardBeforeAuth(scope.clientIp, options.hasCredential(_request))
    }
}
