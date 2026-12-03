/**
 * 签名失败锁定：按 clientId|IP 维护滑动窗口计数与有界锁表，到期自愈。
 * 复用约定：所有校验实例共享同一份状态；窗口计数与锁表操作收口在本模块，验签层只传键。
 * 关键约束：锁表容量有上限，超限淘汰最早条目；成功验签须立即清零，避免历史失败累积误锁。
 */
import { FAILURE_WINDOW_MS, LOCK_DURATION_MS, MAX_FAILURE_ENTRIES, MAX_SIGNATURE_FAILURES } from './constants'
import { createWindowCounter } from '../../runtime/src/middleware'

/** 签名锁定状态机 */
export interface SignatureLockout {
    readonly noteFailure: (key: string) => void
    readonly isLocked: (key: string) => boolean
    readonly clear: (key: string) => void
    readonly reset: () => void
}

/** 实例内失败计数与锁定表：所有校验服务实例共享同一份状态 */
const failureWindow = createWindowCounter()
const lockTable = new Map<string, number>()

/** 创建签名锁定状态机 */
export function createSignatureLockout(): SignatureLockout {
    return {
        noteFailure(key): void {
            const count = failureWindow.bump(key, FAILURE_WINDOW_MS)
            if (count < MAX_SIGNATURE_FAILURES) return
            if (lockTable.size >= MAX_FAILURE_ENTRIES) {
                const oldest = lockTable.keys().next()
                if (!oldest.done) lockTable.delete(oldest.value)
            }
            lockTable.set(key, Date.now() + LOCK_DURATION_MS)
        },
        isLocked(key): boolean {
            const lockedUntil = lockTable.get(key)
            if (lockedUntil === undefined) return false
            if (lockedUntil <= Date.now()) {
                lockTable.delete(key)
                failureWindow.reset(key)
                return false
            }
            return true
        },
        clear(key): void {
            failureWindow.reset(key)
            lockTable.delete(key)
        },
        reset(): void {
            failureWindow.clear()
            lockTable.clear()
        },
    }
}

/** 重置失败计数与锁定状态：仅测试使用 */
export function resetSignatureLockout(): void {
    failureWindow.clear()
    lockTable.clear()
}
