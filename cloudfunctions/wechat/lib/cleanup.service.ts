/**
 * 过期数据治理：按 expireAt 条件删除事件与审计文档，不依赖平台 TTL。
 * 复用约定：存储委托 store，副作用调度取自 runtime；不由业务 handler 直接触发。
 * 关键约束：每小时最多触发一次，清理失败只降级记录，绝不阻断或延迟响应。
 */
import { WECHAT_COLLECTIONS } from './constants'
import { getStore } from './store'
import { runSideEffectDetached } from '../../../packages/runtime/src/middleware'

/** 清理最小间隔：1 小时 */
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000

/** 上次清理时间：进程内状态，重启后可立刻清理一次 */
let lastCleanupAt = 0

/** 低频触发过期清理：不等待、不抛错 */
export function maybeCleanupExpired(): void {
    const now = Date.now()
    if (now - lastCleanupAt < CLEANUP_INTERVAL_MS) return
    lastCleanupAt = now
    runSideEffectDetached('wechat.cleanup', async () => {
        const store = getStore()
        await store.removeWhereLt(WECHAT_COLLECTIONS.events, 'expireAt', now)
        await store.removeWhereLt(WECHAT_COLLECTIONS.auditLogs, 'expireAt', now)
    })
}
