/**
 * 停用设备：把 `wx_clients.status` 置为 disabled，并同时吊销其全部会话。
 * 复用约定：与云函数共用 disableClient，保证「停用」与「吊销会话」两步不会被漏掉其中一步。
 * 关键约束：只影响目标设备，其它设备与会话不受影响；运行后写一条审计事件。
 * 运行方式：`pnpm --dir cloudbase exec tsx scripts/ops/revoke-device.ts <clientId>`
 */
import { disableClient } from '../../cloudfunctions/cloudbase/lib/deviceAuth'
import { createRequestId } from '../../cloudfunctions/wechat/lib/crypto'
import { logEvent } from '../../cloudfunctions/wechat/lib/logger'

const clientId = process.argv[2]

if (clientId === undefined || clientId.length === 0) {
    console.error('用法：tsx scripts/ops/revoke-device.ts <clientId>')
    process.exit(1)
}

await disableClient(clientId)

await logEvent({
    eventType: 'audit',
    requestId: createRequestId(),
    clientId,
    account: null,
    action: 'script.revoke-device',
    clientIp: null,
    detail: `停用设备 ${clientId} 并吊销其全部会话`,
})

console.log(`已停用设备 ${clientId}，其全部会话已失效`)
