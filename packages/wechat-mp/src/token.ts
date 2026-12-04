/**
 * 令牌策略纯逻辑：过期判定、提前刷新窗口、并发锁参数与失败退避。
 * 复用约定：只做数值与判定，不读写存储、不发请求；存储与刷新编排由函数层注入。
 * 关键约束：提前 5 分钟视为过期，避免临界点请求拿到即将失效的凭据；
 * 退避有上限，连续失败不得导致无限增长的等待。
 */

/** 提前刷新窗口：凭据到期前 5 分钟即视为需要刷新 */
export const TOKEN_SAFETY_MS = 300_000

/** 并发刷新锁的持有时长：超过该时长视为持有者已失联，可被接管 */
export const TOKEN_LOCK_MS = 15_000

/** 退避上限：连续失败时最长等待 60 秒 */
const MAX_BACKOFF_MS = 60_000

/** 判断凭据是否新鲜：到期时间减去安全窗口后仍大于当前时间 */
export function isTokenFresh(expiresAt: number, now: number): boolean {
    return Number.isFinite(expiresAt) && expiresAt - now > TOKEN_SAFETY_MS
}

/** 由微信返回的 expires_in（秒）换算落库的绝对到期时间 */
export function nextExpiresAt(expiresInSeconds: number, now: number): number {
    if (!Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0) return now
    return now + Math.max(0, expiresInSeconds - TOKEN_SAFETY_MS / 1000) * 1000
}

/** 刷新失败退避：2 的 failCount 次方，单位毫秒，上限 60 秒 */
export function refreshBackoffMs(failCount: number): number {
    if (!Number.isFinite(failCount) || failCount <= 0) return 1000
    const exponent = Math.min(Math.floor(failCount), 6)
    return Math.min(MAX_BACKOFF_MS, 1000 * 2 ** exponent)
}

