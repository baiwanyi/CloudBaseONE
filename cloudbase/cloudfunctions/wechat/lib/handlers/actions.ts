/**
 * 动作自省端点：返回已登记动作清单，供客户端做能力探测。
 * 复用约定：清单直接取 actionRegistry，响应经 requestScope 统一包络；会话校验委托 sessionGuard。
 * 关键约束：只暴露动作名与参数白名单，不返回上游路径、凭据或任何内部配置。
 */
import type { ProxyResponse } from '../../types'
import type { RequestScope } from '../requestScope'
import { assertMethodAllowed, type DispatchResult } from '../../../../packages/runtime/src/middleware'
import { allowedMethodsFor } from '../../api'
import { listActions } from '../actionRegistry'
import { ENDPOINTS } from '../endpoints'
import { MSG } from '../messageTexts'
import { okResult } from '../requestScope'
import { verifySession } from '../sessionGuard'

/** 处理动作清单查询 */
export async function handleActions(
    method: string,
    scope: RequestScope,
    headers: Record<string, string>,
): Promise<DispatchResult<ProxyResponse>> {
    assertMethodAllowed(method, allowedMethodsFor(ENDPOINTS.actions), MSG.common.methodGet)
    await verifySession(scope, headers, null, null)
    return okResult(scope.requestId, null, { actions: listActions().map((item) => ({ ...item, params: [...item.params] })) }, {
        attempts: 0,
        durationMs: Date.now() - scope.startedAt,
    })
}
