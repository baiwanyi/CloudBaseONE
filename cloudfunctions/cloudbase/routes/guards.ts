/**
 * 设备路由守卫：把「来源 IP → 方法白名单 → 鉴权 → 降级拦截 → 准入闸门」固化为可声明式挂载的守卫链。
 * 复用约定：验签与会话校验委托 lib/deviceAuth，准入闸门委托 lib/quotaGuard，方法断言取自 middleware；
 * 本模块只做顺序编排与作用域回填，不实现任何校验算法。
 * 关键约束：方法断言必须早于动作赋值，保证 405 响应的 action 仍为初值；
 * 守卫回填 scope.auth 后 handler 不再重复验签；降级拦截只对写操作生效，由挂载时显式声明；
 * 来源 IP 由守卫按配置字段重解析并回填，签名守卫只读 scope.clientIp，不二次解析事件。
 */
import type { RouteScope } from '../lib/response'
import { type AuthContext, DeviceAuthError, type SessionAuthContext } from '../../../packages/device-auth/src'
import { assertMethodAllowed, extractBearerToken, type HttpGuard } from '../../../packages/runtime/src/middleware'
import { isSourceAllowed, readAccessSnapshot } from '../lib/accessControl'
import { getConfig } from '../lib/config'
import { assertNotDegraded, verifyCloudbaseInfoSession, verifySessionRequest, verifySignatureRequest } from '../lib/deviceAuth'
import { resolveClientIp } from '../lib/ipGuard'
import { ENDPOINT_MESSAGES } from '../lib/messages'
import { guardDeviceAccess } from '../lib/quotaGuard'

/** 动作未识别时的初值：方法校验失败时保留在作用域里，保证 405 响应与既有契约一致 */
const UNKNOWN_ACTION = 'device.auth/unknown'

/** 鉴权结果缺失的编排错误文案：守卫已在 handler 之前执行，缺失说明路由接线有误 */
const MISSING_AUTH_MESSAGE = '鉴权结果缺失'

/** 签名头四元组 */
interface SignatureHeaders {
    readonly clientId: string
    readonly timestamp: string
    readonly nonce: string
    readonly signature: string
}

/** 读取签名头：任一字段为空即视为格式不合法 */
function readSignatureHeaders(headers: Record<string, string>): SignatureHeaders {
    const clientId = headers['x-wx-client-id'] ?? ''
    const timestamp = headers['x-wx-timestamp'] ?? ''
    const nonce = headers['x-wx-nonce'] ?? ''
    const signature = headers['x-wx-signature'] ?? ''
    if (clientId.length === 0 || timestamp.length === 0 || nonce.length === 0 || signature.length === 0) {
        throw new DeviceAuthError({ code: 'AUTH_INVALID', message: '签名头缺失或格式不合法', kind: 'auth' })
    }
    return { clientId, timestamp, nonce, signature }
}

/** 读取 Bearer 令牌：缺失与畸形统一为 AUTH_INVALID */
function readBearer(headers: Record<string, string>): string {
    const token = extractBearerToken(headers['authorization'] ?? '')
    if (token === null) {
        throw new DeviceAuthError({ code: 'AUTH_INVALID', message: ENDPOINT_MESSAGES.missingBearer, kind: 'auth' })
    }
    return token
}

/** 来源 IP 守卫：按配置字段重解析并回填，供限流与失败锁定使用 */
export function createClientIpGuard(): HttpGuard<RouteScope> {
    return (request, scope): void => {
        scope.clientIp = resolveClientIp(request.event, getConfig())
    }
}

/** 来源准入守卫：按 NoSQL 规则判定来源是否放行，须排在来源 IP 守卫之后 */
export function createAccessControlGuard(): HttpGuard<RouteScope> {
    return async (_request, scope): Promise<void> => {
        const snapshot = await readAccessSnapshot()
        if (!isSourceAllowed(snapshot, scope.clientIp)) {
            throw new DeviceAuthError({
                code: 'AUTH_FORBIDDEN',
                message: ENDPOINT_MESSAGES.accessDenied,
                kind: 'authz',
            })
        }
    }
}

/** 方法守卫：先置未识别动作，再断言方法，通过后才写入真实动作名 */
export function createMethodGuard(
    action: string,
    allowed: readonly string[],
    messageOf: (method: string) => string,
): HttpGuard<RouteScope> {
    return (request, scope): void => {
        scope.action = UNKNOWN_ACTION
        assertMethodAllowed(request.method, allowed, messageOf(request.method))
        scope.action = action
    }
}

/** 签名通道守卫：验签 → 降级拦截（写操作）→ 设备准入闸门 → 回填作用域 */
export function createSignatureGuard(action: string, isWrite: boolean): HttpGuard<RouteScope> {
    return async (request, scope): Promise<void> => {
        const auth = await verifySignatureRequest({
            ...readSignatureHeaders(request.headers),
            rawBody: request.rawBody,
            clientIp: scope.clientIp,
            action,
            account: null,
        })
        if (isWrite) {
            assertNotDegraded(auth)
        }
        await guardDeviceAccess(auth.client, action)
        scope.auth = auth
        scope.clientId = auth.client._id
    }
}

/** 会话通道守卫：Bearer 校验 → 降级拦截（写操作）→ 设备准入闸门 → 回填作用域 */
export function createSessionGuard(action: string, isWrite: boolean): HttpGuard<RouteScope> {
    return async (request, scope): Promise<void> => {
        const auth = await verifySessionRequest({
            sessionToken: readBearer(request.headers),
            action,
            account: null,
        })
        if (isWrite) {
            assertNotDegraded(auth)
        }
        await guardDeviceAccess(auth.client, action)
        scope.auth = auth
        scope.clientId = auth.client._id
    }
}

/** 云开发信息守卫：会话校验只授予 cloudbase.info 动作，不加载签名主密钥 */
export function createInfoSessionGuard(action: string): HttpGuard<RouteScope> {
    return async (request, scope): Promise<void> => {
        const auth = await verifyCloudbaseInfoSession(readBearer(request.headers))
        await guardDeviceAccess(auth.client, action)
        scope.auth = auth
        scope.clientId = auth.client._id
    }
}

/** 读取签名通道验签结果：守卫已在 handler 之前执行，缺失属编排错误 */
export function requireSignatureAuth(scope: RouteScope): AuthContext {
    const auth = scope.auth
    if (auth === null || auth.kind !== 'signature') {
        throw new DeviceAuthError({ code: 'INTERNAL_ERROR', message: MISSING_AUTH_MESSAGE, kind: 'internal' })
    }
    return auth
}

/** 读取会话通道校验结果：守卫已在 handler 之前执行，缺失属编排错误 */
export function requireSessionAuth(scope: RouteScope): SessionAuthContext {
    const auth = scope.auth
    if (auth === null || auth.session === null) {
        throw new DeviceAuthError({ code: 'INTERNAL_ERROR', message: MISSING_AUTH_MESSAGE, kind: 'internal' })
    }
    return { ...auth, kind: 'session', session: auth.session }
}
