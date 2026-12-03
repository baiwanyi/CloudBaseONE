/**
 * 链式代理账号同步：把客户端的账号资料请求转发到 wechat 的业务端点。
 * 复用约定：会话有效性由本函数复用 wechat-auth 校验一次，业务侧授权仍由 wechat 侧判定；
 * 请求管线、包络解析与错误归一直接复用同目录的 invoke 处理器，不重复实现。
 * 关键约束：Authorization 头原样透传，请求体不做任何改写；任何字段都不得回传密钥原文；
 * 上游不可用时归一为网关错误，不把 fetch 异常细节暴露给调用方。
 */
import { readUpstreamEnvelope, toDispatch } from './proxyInvoke'
import type { CloudFunctionRequest, DispatchResult } from '../../../../packages/runtime/src/middleware'
import type { RoutePayload, RouteScope } from '../../lib/response'
import { extractBearerToken } from '../../../../packages/runtime/src/middleware'
import { DeviceAuthError } from '../../../../packages/wechat-auth/src'
import { getConfig } from '../../lib/config'
import { verifySessionRequest } from '../../lib/deviceAuth'
import { GovernanceError } from '../../lib/governance-errors'
import { resolveClientIp } from '../../lib/ipGuard'

/** 上游超时：与业务调用共用同一预算 */
const UPSTREAM_TIMEOUT_MS = 55_000

/** 构造会话无效错误 */
function authInvalid(message: string): DeviceAuthError {
    return new DeviceAuthError({ code: 'AUTH_INVALID', message })
}

/** 转发账号资料同步请求 */
export async function handleProxyAccountSync(
    request: CloudFunctionRequest,
    scope: RouteScope,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const config = getConfig()
    scope.clientIp = resolveClientIp(request.event, config)
    const authorization = request.headers['authorization']
    if (authorization === undefined) {
        throw authInvalid('缺少会话令牌')
    }
    const token = extractBearerToken(authorization)
    if (token === null) {
        throw authInvalid('会话令牌格式无效')
    }
    const auth = await verifySessionRequest({ sessionToken: token, action: null, account: null })
    scope.clientId = auth.client._id

    let response: Response
    try {
        response = await fetch(`${config.wechatGatewayOrigin}/wechat/v1/accounts/sync`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: authorization,
            },
            body: request.rawBody,
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        })
    } catch {
        throw new GovernanceError({ code: 'UPSTREAM_UNAVAILABLE', message: '账号同步服务暂时不可用，请稍后重试' })
    }
    const raw: unknown = await response.json()
    const envelope = readUpstreamEnvelope(raw)
    if (envelope === null) {
        throw new GovernanceError({ code: 'UPSTREAM_UNAVAILABLE', message: '账号同步响应结构异常，请稍后重试' })
    }
    return toDispatch(scope, response.status, envelope)
}
