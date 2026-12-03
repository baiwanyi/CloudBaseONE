/**
 * IP 名单删除端点：owner 移除指定 IP 的名单记录。
 * 复用约定：路径段解码后交给 lib/ipPolicy，会话与 owner 角色校验走 sessionGuard，
 * 响应由 requestScope 统一构造；不存在的记录返回 removed=false 而非错误。
 * 关键约束：明文 IP 只从路径段短暂进入，落库定位由名单模块哈希完成；审计记录只写操作结果。
 */
import type { ProxyResponse } from '../../types'
import type { RequestScope } from '../requestScope'
import { assertMethodAllowed, type DispatchResult } from '../../../../packages/runtime/src/middleware'
import { allowedMethodsFor } from '../../api'
import { ENDPOINTS } from '../endpoints'
import { badRequest } from '../errors'
import { removeNameEntry } from '../ipPolicy'
import { logEvent } from '../logger'
import { MSG } from '../messageTexts'
import { okResult } from '../requestScope'
import { assertOwner, verifySession } from '../sessionGuard'

/** 处理指定 IP 的名单移除 */
export async function handleIpDeletion(
    method: string,
    path: string,
    scope: RequestScope,
    headers: Record<string, string>,
): Promise<DispatchResult<ProxyResponse>> {
    assertMethodAllowed(method, allowedMethodsFor(ENDPOINTS.ipsPrefix), MSG.common.methodDelete)
    const auth = await verifySession(scope, headers, null, null)
    assertOwner(auth)
    const rawIp = decodeURIComponent(path.slice(ENDPOINTS.ipsPrefix.length))
    if (rawIp.length === 0) {
        throw badRequest(MSG.common.ipMissing)
    }
    let isRemoved: boolean
    try {
        isRemoved = await removeNameEntry(rawIp)
    } catch (error) {
        if (error instanceof Error && error.message.includes(MSG.common.ipBadFormat)) {
            throw badRequest(MSG.common.ipInvalid)
        }
        throw error
    }
    await logEvent({
        eventType: 'audit',
        requestId: scope.requestId,
        clientId: auth.client._id,
        account: null,
        action: MSG.audit.removeIps,
        clientIp: scope.clientIp,
        detail: isRemoved ? MSG.common.removed : MSG.common.notFound,
    })
    return okResult(scope.requestId, null, { removed: isRemoved }, { attempts: 0, durationMs: Date.now() - scope.startedAt })
}
