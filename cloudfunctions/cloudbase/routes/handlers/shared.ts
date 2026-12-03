/**
 * 设备鉴权端点处理器的共享能力：签名头、Bearer 令牌、会话授予响应与 Bearer 会话校验。
 * 复用约定：令牌语法由 middleware 解析，会话校验复用 lib/deviceAuth 的装配，
 * 作用域字段由 lib/response 的 RouteScope 收窄；本模块只做读取与前置校验，不编排业务。
 * 关键约束：会话校验结果必须回填 scope.clientId 供日志使用；缺凭据与畸形凭据统一为 AUTH_INVALID；
 * 会话通过后必须再过设备访问闸门：qps/burst 限流与日配额扣减都取自设备档案。
 */
import type { RouteScope } from '../../lib/response'
import { DeviceAuthError } from '../../../../packages/device-auth/src'
import { extractBearerToken, readUserAgent, type CloudFunctionRequest } from '../../../../packages/runtime/src/middleware'
import { verifySessionRequest } from '../../lib/deviceAuth'
import { ENDPOINT_MESSAGES } from '../../lib/messages'
import { guardDeviceAccess } from '../../lib/quotaGuard'

/** 签名头四元组 */
export interface SignatureHeaders {
    readonly clientId: string
    readonly timestamp: string
    readonly nonce: string
    readonly signature: string
}

/** 读取签名头：任一字段为空即视为格式不合法 */
export function readSignatureHeaders(headers: Record<string, string>): SignatureHeaders {
    const clientId = headers['x-wx-client-id'] ?? ''
    const timestamp = headers['x-wx-timestamp'] ?? ''
    const nonce = headers['x-wx-nonce'] ?? ''
    const signature = headers['x-wx-signature'] ?? ''
    if (clientId.length === 0 || timestamp.length === 0 || nonce.length === 0 || signature.length === 0) {
        throw new DeviceAuthError({ code: 'AUTH_INVALID', message: '签名头缺失或格式不合法', kind: 'auth' })
    }
    return { clientId, timestamp, nonce, signature }
}

/** 读取 Bearer 令牌 */
export function readBearer(headers: Record<string, string>): string {
    const token = extractBearerToken(headers['authorization'] ?? '')
    if (token === null) {
        throw new DeviceAuthError({ code: 'AUTH_INVALID', message: ENDPOINT_MESSAGES.missingBearer, kind: 'auth' })
    }
    return token
}

/** 构造会话授予响应：只输出白名单字段 */
export function grantPayload(
    grant: { sessionToken: string; sessionExpiresIn: number; refreshToken: string; refreshExpiresIn: number },
): Record<string, unknown> {
    return {
        sessionToken: grant.sessionToken,
        sessionExpiresIn: grant.sessionExpiresIn,
        refreshToken: grant.refreshToken,
        refreshExpiresIn: grant.refreshExpiresIn,
    }
}

/** 读取 User-Agent：审计展示用，由中间件裁剪长度 */
export function readRequestUserAgent(request: CloudFunctionRequest): string {
    return readUserAgent(request.headers)
}

/** Bearer 会话校验：成功后回填 scope.clientId */
export async function readVerifiedSession(
    request: CloudFunctionRequest,
    scope: RouteScope,
): Promise<Awaited<ReturnType<typeof verifySessionRequest>>> {
    const token = readBearer(request.headers)
    const auth = await verifySessionRequest({ sessionToken: token, action: null, account: null })
    await guardDeviceAccess(auth.client, scope.action)
    scope.clientId = auth.client._id
    return auth
}
