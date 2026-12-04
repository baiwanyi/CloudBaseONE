/**
 * 请求日志落库服务：把共享 RequestLogEntry 写入 cb_request_logs，保留控制台日志之外的可审计副本。
 * 复用约定：字段取自 shared/request-log 的固定标量集合，写入复用 lib/store 的 insertDoc；
 * 集合名、TTL 与索引口径沿用 docs/deployment.md 既有约定（主键 requestId、TTL 30 天、clientId + createdAt）。
 * 关键约束：不写请求体、请求头、令牌与环境变量；主键冲突时 insertDoc 返回 false 属正常幂等分支；
 * 写入失败由 onCompleted 的 fail-safe 钩子吞掉，不得影响已生成的响应。
 */
import { CLOUDBASE_COLLECTIONS } from './constants'
import { getStore } from './store'
import type { RequestLogEntry } from '../../../packages/runtime/src/shared/request-log'

/** 日志保留 30 天，与部署手册的 TTL 索引口径一致 */
const LOG_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** 写入一条请求日志：返回是否写入成功，主键重复时返回 false */
export async function writeRequestLog(entry: RequestLogEntry): Promise<boolean> {
    const createdAt = Date.now()
    return getStore().insertDoc(CLOUDBASE_COLLECTIONS.logs, entry.requestId, {
        ...entry,
        eventType: entry.action,
        createdAt,
        expireAt: createdAt + LOG_TTL_MS,
    })
}
