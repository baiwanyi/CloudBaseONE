/**
 * 连接池注册表：同配置共享一个 Pool，按实例引用计数决定何时真正关闭。
 * 复用约定：PgSdk 只通过 acquirePool/releasePool 取得连接池，不自行 new Pool；
 * 池键由配置指纹生成，凭证变化会派生新池，避免串用旧凭证。
 * 关键约束：引用计数归零才 end()，end 后不可复用；空闲池数量有上限，超出时淘汰最久未用的；
 * 必须监听 pool 的 error 事件，否则空闲连接异常会作为未捕获事件终止进程。
 */
import { Pool } from 'pg'
import { buildPoolKey, toPoolConfig } from './config'
import { PgSdkError } from './errors'
import type { PgPoolStats, ResolvedPgConfig } from './types'

/** 空闲池缓存上限：多环境或多凭证场景下的资源水位 */
const MAX_IDLE_POOLS = 5

/** 池条目：连接池、租约计数与最近使用时间 */
interface PoolEntry {
    readonly pool: Pool
    refCount: number
    lastUsedAt: number
}

/** 池注册表：键为配置指纹，保持插入顺序便于淘汰 */
const entries = new Map<string, PoolEntry>()

/** 关闭期间拒绝新建，避免 shutdown 快照遗漏刚登记的池 */
let isShuttingDown = false

/** 淘汰最久未使用的空闲池，为新建池腾出名额 */
function evictIdlePools(): void {
    if (entries.size < MAX_IDLE_POOLS) return
    const idle = [...entries.entries()]
        .filter(([, entry]) => entry.refCount <= 0)
        .sort((left, right) => left[1].lastUsedAt - right[1].lastUsedAt)
    const excess = entries.size - MAX_IDLE_POOLS + 1
    for (const [key, entry] of idle.slice(0, excess)) {
        entries.delete(key)
        void entry.pool.end().catch(() => undefined)
    }
}

/**
 * 取得连接池租约：同配置复用同一池，引用计数加一。
 * @param config 归一化配置
 * @returns 连接池与池键（释放租约时需要）
 */
export function acquirePool(config: ResolvedPgConfig): { pool: Pool; key: string } {
    if (isShuttingDown) {
        throw new PgSdkError('PG_CLIENT_CLOSED', 'config', '连接池正在关闭，暂不接受新实例')
    }
    const key = buildPoolKey(config)
    const existing = entries.get(key)
    if (existing !== undefined) {
        existing.refCount += 1
        existing.lastUsedAt = Date.now()
        return { pool: existing.pool, key }
    }
    evictIdlePools()
    const pool = new Pool(toPoolConfig(config))
    // 空闲连接异常（如服务端重启）必须在此消化，否则 EventEmitter 会以未捕获错误终止进程；
    // 只输出池指纹与错误类型，不带连接串、账号或密码，便于定位且不泄露凭证
    pool.on('error', (error: Error) => {
        const fingerprint = key.split(':').pop()?.slice(0, 8) ?? 'unknown'
        console.warn(`[pg] 空闲连接异常（pool=${fingerprint}，${error.name}）`)
    })
    entries.set(key, { pool, refCount: 1, lastUsedAt: Date.now() })
    return { pool, key }
}

/**
 * 释放连接池租约：计数归零时关闭连接池。
 * @param key acquirePool 返回的池键
 */
export async function releasePool(key: string): Promise<void> {
    const entry = entries.get(key)
    if (entry === undefined) return
    entry.refCount = Math.max(0, entry.refCount - 1)
    if (entry.refCount > 0) {
        entry.lastUsedAt = Date.now()
        return
    }
    entries.delete(key)
    try {
        await entry.pool.end()
    } catch {
        // 关闭失败不影响租约释放：池已从注册表移除，后续不会再被复用
    }
}

/**
 * 关闭全部连接池：进程退出或云函数冷启动前调用。
 */
export async function closeAllPools(): Promise<void> {
    isShuttingDown = true
    try {
        const snapshot = [...entries.values()]
        entries.clear()
        await Promise.all(snapshot.map(async (entry): Promise<void> => {
            try {
                await entry.pool.end()
            } catch {
                // 单个池关闭失败不阻断其余池
            }
        }))
    } finally {
        isShuttingDown = false
    }
}

/**
 * 读取连接池运行状态。
 * @param key 池键
 * @returns 连接数、等待数与租约计数；池已关闭时全部为 0
 */
export function readPoolStats(key: string): PgPoolStats {
    const entry = entries.get(key)
    if (entry === undefined) {
        return { total: 0, idle: 0, waiting: 0, expired: 0, refCount: 0 }
    }
    return {
        total: entry.pool.totalCount,
        idle: entry.pool.idleCount,
        waiting: entry.pool.waitingCount,
        expired: entry.pool.expiredCount,
        refCount: entry.refCount,
    }
}
