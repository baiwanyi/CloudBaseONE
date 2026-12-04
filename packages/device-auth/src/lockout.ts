/**
 * 失败锁定：跨实例共享的失败计数窗口与锁定期，状态经注入的存储适配器读写。
 * 复用约定：窗口重置用条件更新、达阈值用条件自增，阈值与时长由调用方注入。
 * 关键约束：达阈值须由「条件自增返回 0」判定；窗口重置同步刷新 expireAt 防止 TTL 提前清文档；
 * 读失败按未锁定放行（fail-open），HMAC 与配对码熵是主防线；
 * 成功路径仅清除不高于快照值的失败计数，避免抹掉并发新增的失败。
 */
import type { LockoutState, LockoutStore } from './types'

/** 失败锁定选项 */
export interface FailureLockoutOptions {
    readonly store: LockoutStore
    /** 键名前缀：区分不同用途（签名失败、配对尝试等） */
    readonly namespace: string
    /** 达到该失败次数即锁定 */
    readonly failureLimit: number
    /** 失败计数窗口 */
    readonly windowMs: number
    /** 锁定持续时长 */
    readonly lockMs: number
}

/** 失败锁定能力 */
export interface FailureLockout {
    /** 读取锁定状态：存储不可用时按未锁定返回 */
    readonly read: (key: string) => Promise<LockoutState>
    /** 记录一次失败：达到阈值时写入锁定 */
    readonly noteFailure: (key: string) => Promise<void>
    /** 直接写入锁定：供「按窗口计数判定」的调用方使用 */
    readonly lock: (key: string, lockedUntil: number) => Promise<void>
    /** 清除该键的失败计数与锁定 */
    readonly clear: (key: string) => Promise<void>
    /** 仅当失败计数不高于快照值时重置，避免抹掉并发新增的失败 */
    readonly clearIfFailCountAtMost: (key: string, maxFailCount: number) => Promise<void>
}

/** 锁定文档主键：命名空间与业务键拼接，避免不同用途共用计数 */
function recordId(namespace: string, key: string): string {
    return `lock:${namespace}:${key}`
}

/** 创建失败锁定状态机 */
export function createFailureLockout(options: FailureLockoutOptions): FailureLockout {
    const { store, namespace } = options

    /** 创建初始记录：已存在时跳过，属正常分支 */
    async function ensureRecord(id: string, now: number): Promise<void> {
        await store.insert(id, {
            failCount: 0,
            windowStart: now,
            lockedUntil: 0,
            expireAt: now + options.windowMs,
        })
    }

    return {
        async read(key: string): Promise<LockoutState> {
            let raw: Record<string, unknown> | null
            try {
                raw = await store.get(recordId(namespace, key))
            } catch {
                return { lockedUntil: null, failCount: 0 }
            }
            if (raw === null) {
                return { lockedUntil: null, failCount: 0 }
            }
            const now = Date.now()
            const until = raw['lockedUntil']
            const failCount = raw['failCount']
            const windowStart = raw['windowStart']
            const isFresh = typeof windowStart === 'number' && now >= windowStart && now - windowStart <= options.windowMs
            return {
                lockedUntil: typeof until === 'number' && until > now ? until : null,
                failCount: isFresh && typeof failCount === 'number' ? failCount : 0,
            }
        },

        async noteFailure(key: string): Promise<void> {
            const id = recordId(namespace, key)
            const now = Date.now()
            try {
                await ensureRecord(id, now)
                // 只重置已过期窗口：未过期窗口的计数必须保留，否则连续失败会被拆成多个窗口
                // 同步刷新 expireAt，避免新窗口的计数被旧 TTL 提前清理
                await store.updateWhereLt(id, 'windowStart', now - options.windowMs, {
                    failCount: 0,
                    windowStart: now,
                    expireAt: now + options.windowMs,
                })
                // 自增上限取 failureLimit - 1：第 failureLimit 次失败时条件不再成立，返回 0 即达阈值
                const isCounted = await store.incWhereLessThan(id, 'failCount', 1, options.failureLimit - 1)
                if (isCounted === 1) {
                    // 确保 TTL 覆盖当前窗口终点，避免锁定期前文档被清理
                    await store.update(id, { expireAt: now + options.windowMs })
                    return
                }
                await store.update(id, { lockedUntil: now + options.lockMs, expireAt: now + options.lockMs })
            } catch {
                // 与 read 的 fail-open 口径一致：治理存储故障不应把签名失败放大成 500
            }
        },

        async lock(key: string, lockedUntil: number): Promise<void> {
            const id = recordId(namespace, key)
            const now = Date.now()
            await ensureRecord(id, now)
            await store.update(id, {
                failCount: 0,
                windowStart: now,
                lockedUntil,
                expireAt: lockedUntil,
            })
        },

        async clear(key: string): Promise<void> {
            await store.remove(recordId(namespace, key))
        },

        async clearIfFailCountAtMost(key: string, maxFailCount: number): Promise<void> {
            const id = recordId(namespace, key)
            const now = Date.now()
            try {
                await store.updateWhereLt(id, 'failCount', maxFailCount + 1, {
                    failCount: 0,
                    windowStart: now,
                    expireAt: now + options.windowMs,
                })
            } catch {
                // 与 read/noteFailure 同口径：治理存储故障不应让已验签成功的请求反向失败
            }
        },
    }
}
