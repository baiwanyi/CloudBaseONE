/**
 * 副作用安全执行：把「失败只降级、不影响主流程」的异常处置收敛为一处。
 * 复用约定：仅包裹可安全跳过的副作用（配额回滚、状态标记、日志落库、完成钩子），
 * 调用点自行判断是否使用本工具；等待版默认对非 Error 重抛，可显式要求全部吞掉；脱离版一律吞掉。
 * 关键约束：输出只含调用点标签与经脱敏截断的错误摘要，不得写入请求体、令牌或环境变量取值；
 * 同步抛出与异步拒绝同等处理，避免产生未处理的 Promise rejection。
 */
import { sanitizeText } from './sanitize'

/** 记录失败摘要：strict 为真时非 Error 值重抛，避免把系统级异常当成普通失败吞掉 */
function reportFailure(label: string, error: unknown, strict: boolean): void {
    if (strict && !(error instanceof Error)) {
        throw error
    }
    const detail = error instanceof Error ? error.message : String(error)
    console.error(`[middleware] ${label} 失败`, sanitizeText(detail, 80))
}

/**
 * 等待一次可跳过的副作用完成。
 * 默认 Error 被吞掉并降级到 console、非 Error 值重抛；swallowAll 为真时一律吞掉。
 * 完成钩子这类「绝不能影响已生成响应」的调用点必须传 swallowAll。
 */
export async function runSideEffectSafely(
    label: string,
    task: () => void | Promise<void>,
    swallowAll = false,
): Promise<void> {
    try {
        await task()
    } catch (error) {
        reportFailure(label, error, !swallowAll)
    }
}

/**
 * 不等待地执行一次可跳过的副作用。
 * 同步抛出与异步拒绝都只降级记录，绝不向调用方传播——用于响应渲染前的完成钩子。
 */
export function runSideEffectDetached(label: string, task: () => void | Promise<void>): void {
    try {
        const outcome = task()
        if (outcome === undefined) {
            return
        }
        void outcome.catch((error: unknown) => {
            reportFailure(label, error, false)
        })
    } catch (error) {
        reportFailure(label, error, false)
    }
}
