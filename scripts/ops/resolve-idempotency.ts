/**
 * 处置超时的幂等占位：人工到公众号后台核对后，把停在 `pending` 的记录改为 `failed` 或 `done`。
 * 复用约定：直接读 `cb_wechat_idempotency`（主键已是 sha256 摘要），与 guard 的三状态语义保持一致。
 * 关键约束：**不要**直接删记录后让客户端重发——首次执行可能其实已成功，删记录会绕过去重；
 * 改 `failed` 表示确认未产生实体（允许同键重跑），改 `done` 表示确认已成功（作废该键后续请求）。
 * 运行方式：`pnpm --dir cloudbase exec tsx scripts/ops/resolve-idempotency.ts <记录ID> --as failed|done [--result media_id=xxx]`
 */
import { COLLECTIONS } from '../../cloudfunctions/wechat/lib/constants'
import { logEvent } from '../../cloudfunctions/wechat/lib/logger'
import { getDoc, setDoc } from '../../cloudfunctions/wechat/lib/repository'
import { createRequestId } from '../../packages/wechat-auth/src/crypto'

const args = process.argv.slice(2)
const recordId = args[0]
const targetIndex = args.indexOf('--as')
const target = targetIndex >= 0 ? args[targetIndex + 1] : undefined
const resultIndex = args.indexOf('--result')
const resultPair = resultIndex >= 0 ? args[resultIndex + 1] : undefined

if (recordId === undefined || (target !== 'failed' && target !== 'done')) {
    console.error('用法：tsx scripts/ops/resolve-idempotency.ts <记录ID> --as failed|done [--result field=value]')
    process.exit(1)
}

const existing = await getDoc(COLLECTIONS.idempotency, recordId)
if (existing === null) {
    console.error(`记录 ${recordId} 不存在`)
    process.exit(1)
}
const status = existing['status']
if (status !== 'pending') {
    console.error(`记录状态为 ${String(status)}，只有 pending 需要人工处置`)
    process.exit(1)
}

const replayResult: Record<string, unknown> = {}
if (resultPair !== undefined) {
    const separatorIndex = resultPair.indexOf('=')
    if (separatorIndex > 0) {
        replayResult[resultPair.slice(0, separatorIndex)] = resultPair.slice(separatorIndex + 1)
    }
}

await setDoc(COLLECTIONS.idempotency, recordId, {
    clientId: existing['clientId'],
    action: existing['action'],
    status: target,
    result: target === 'done' && Object.keys(replayResult).length > 0 ? replayResult : null,
    errorCode: target === 'failed' ? 'IDEMPOTENCY_STUCK' : null,
    createdAt: existing['createdAt'],
    completedAt: Date.now(),
    expireAt: existing['expireAt'],
})

await logEvent({
    eventType: 'audit',
    requestId: createRequestId(),
    clientId: typeof existing['clientId'] === 'string' ? existing['clientId'] : null,
    account: null,
    action: 'script.resolve-idempotency',
    clientIp: null,
    detail: `把 ${recordId} 从 pending 处置为 ${target}`,
})

console.log(`记录 ${recordId} 已处置为 ${target}`)
