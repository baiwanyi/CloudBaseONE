/**
 * 设备鉴权路由：对外提供配对、会话、续期、登出与设备管理端点。
 * 复用约定：HTTP 编排、请求解析、安全响应头、错误归一与日志统一由 middleware 承载；
 * 业务实现来自共享 device-auth 域，本路由只声明端点、注入配置与编排响应。
 * 关键约束：会话令牌与刷新令牌只以摘要落库；配对与鉴权失败按来源 IP 限流；响应只含白名单字段，
 * 不回显密钥、环境 ID、请求头、堆栈或客户端 IP 明文。
 */
import type { CloudFunctionRequest, DispatchResult, ScopeSeed } from '../../../middleware'
import type { CloudbaseFunctionConfig } from '../lib/config'
import {
    assertMethodAllowed,
    createHttpFunction,
    createRequestId,
    extractBearerToken,
    HttpInputError,
    parseJsonObject,
    parseLimitParam,
    parsePositiveIntParam,
    readUserAgent,
} from '../../../middleware'
import { DeviceAuthError } from '../../../middleware/device'
import { type Envelope, failEnvelope, okEnvelope } from '../../../shared/envelope'
import { createEnvelopeNormalizer, type NormalizedFailure } from '../../../shared/error-normalizer'
import { createConsoleRequestLogger } from '../../../shared/request-log'
import { getConfig } from '../lib/config'
import {
    createSession,
    disableClient,
    listDevices,
    pairDevice,
    refreshSession,
    revokeSession,
    verifySessionRequest,
    verifySignatureRequest,
} from '../lib/deviceAuth'
import { API_PREFIX, ENDPOINTS } from '../lib/endpoints'
import { guardAfterAuthFailure, guardPairingAttempt, resolveClientIp } from '../lib/ipGuard'
import { ENDPOINT_MESSAGES } from '../lib/messages'

/** 请求作用域 */
interface DeviceAuthScope {
    readonly requestId: string
    readonly startedAt: number
    clientIp: string | null
    clientId: string | null
    action: string
    readonly bodyBytes: number
    readonly bodyDigest: string
}

/** 响应包络 */
type DeviceAuthPayload = Envelope<Record<string, unknown> | null, string>

/** 端点方法白名单 */
const ALLOWED_METHODS: Readonly<Record<string, readonly string[]>> = {
    [ENDPOINTS.pair]: ['POST'],
    [ENDPOINTS.session]: ['POST'],
    [ENDPOINTS.refresh]: ['POST'],
    [ENDPOINTS.logout]: ['POST'],
    [ENDPOINTS.devices]: ['GET'],
    [ENDPOINTS.devicesPrefix]: ['DELETE'],
}

/** 请求日志 */
const logRequest = createConsoleRequestLogger('device-auth')

/** 构造作用域 */
function createScope(seed: ScopeSeed): DeviceAuthScope {
    return {
        requestId: seed.requestId,
        startedAt: seed.startedAt,
        clientIp: null,
        clientId: null,
        action: 'device.auth/unknown',
        bodyBytes: 0,
        bodyDigest: '',
    }
}

/** 构造 meta */
function buildMeta(scope: DeviceAuthScope): { readonly attempts: number; readonly durationMs: number } {
    return { attempts: 0, durationMs: Date.now() - scope.startedAt }
}

/** 成功响应 */
function okResult(scope: DeviceAuthScope, action: string, data: Record<string, unknown>): DispatchResult<DeviceAuthPayload> {
    return { status: 200, payload: okEnvelope<Record<string, unknown>, string>(scope.requestId, data, buildMeta(scope), action) }
}

/** 移除网关前缀，得到函数内路径 */
function normalizePath(path: string): string {
    if (path === API_PREFIX || path === '/') return '/'
    if (path.startsWith(`${API_PREFIX}/`)) return path.slice(API_PREFIX.length)
    return path
}

/** 取得端点动作名，用于包络 action */
function actionOf(path: string, method: string): string {
    if (path === ENDPOINTS.pair) return 'device.auth/pair'
    if (path === ENDPOINTS.session) return 'device.auth/session'
    if (path === ENDPOINTS.refresh) return 'device.auth/refresh'
    if (path === ENDPOINTS.logout) return 'device.auth/logout'
    if (path === ENDPOINTS.devices && method === 'GET') return 'device.auth/devices'
    if (path.startsWith(ENDPOINTS.devicesPrefix)) return 'device.auth/device/revoke'
    return 'device.auth/unknown'
}

/** 读取签名头 */
function readSignatureHeaders(headers: Record<string, string>): { clientId: string; timestamp: string; nonce: string; signature: string } {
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
function readBearer(headers: Record<string, string>): string {
    const token = extractBearerToken(headers['authorization'] ?? '')
    if (token === null) {
        throw new DeviceAuthError({ code: 'AUTH_INVALID', message: ENDPOINT_MESSAGES.missingBearer, kind: 'auth' })
    }
    return token
}

/** 构造会话授予响应 */
function grantPayload(grant: { sessionToken: string; sessionExpiresIn: number; refreshToken: string; refreshExpiresIn: number }): Record<string, unknown> {
    return {
        sessionToken: grant.sessionToken,
        sessionExpiresIn: grant.sessionExpiresIn,
        refreshToken: grant.refreshToken,
        refreshExpiresIn: grant.refreshExpiresIn,
    }
}

/** 分发端点请求 */
async function dispatch(request: CloudFunctionRequest, scope: DeviceAuthScope): Promise<DispatchResult<DeviceAuthPayload>> {
    const config: CloudbaseFunctionConfig = getConfig()
    scope.clientIp = resolveClientIp(request, config)
    const path = normalizePath(request.path)
    const methods = ALLOWED_METHODS[path]
    if (methods === undefined && !path.startsWith(ENDPOINTS.devicesPrefix)) {
        return {
            status: 404,
            payload: failEnvelope<Record<string, unknown>, string>(scope.requestId, 'device.auth/unknown', {
                code: 'NOT_FOUND',
                errcode: null,
                message: ENDPOINT_MESSAGES.notFound,
                retryable: false,
            }, buildMeta(scope)),
        }
    }
    const allowed = methods ?? ALLOWED_METHODS[ENDPOINTS.devicesPrefix] ?? []
    const methodMessage = request.method === 'GET' ? ENDPOINT_MESSAGES.methodGet
        : request.method === 'DELETE' ? ENDPOINT_MESSAGES.methodDelete
            : ENDPOINT_MESSAGES.methodPost
    assertMethodAllowed(request.method, allowed, methodMessage)
    const action = actionOf(path, request.method)
    scope.action = action

    if (path === ENDPOINTS.pair) {
        guardPairingAttempt(scope.clientIp)
        const body = parseJsonObject(request.rawBody)
        const pairingCode = body['pairingCode']
        const deviceName = body['deviceName']
        if (typeof pairingCode !== 'string' || typeof deviceName !== 'string') {
            throw new DeviceAuthError({ code: 'BAD_REQUEST', message: ENDPOINT_MESSAGES.pairingFields, kind: 'input' })
        }
        try {
            const result = await pairDevice(pairingCode, deviceName)
            scope.clientId = result.clientId
            return okResult(scope, action, {
                clientId: result.clientId,
                clientSecret: result.clientSecret,
                accountHints: [...result.accountHints],
            })
        } catch (error) {
            guardAfterAuthFailure(scope.clientIp)
            throw error
        }
    }

    if (path === ENDPOINTS.session) {
        const headers = readSignatureHeaders(request.headers)
        try {
            const auth = await verifySignatureRequest({
                ...headers,
                rawBody: request.rawBody,
                clientIp: scope.clientIp,
            })
            scope.clientId = auth.client._id
            const grant = await createSession(auth.client._id, auth.client.deviceId, readUserAgent(request.headers))
            return okResult(scope, action, grantPayload(grant))
        } catch (error) {
            guardAfterAuthFailure(scope.clientIp)
            throw error
        }
    }

    if (path === ENDPOINTS.refresh) {
        const headers = readSignatureHeaders(request.headers)
        const body = parseJsonObject(request.rawBody)
        const refreshToken = body['refreshToken']
        if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
            throw new DeviceAuthError({ code: 'BAD_REQUEST', message: ENDPOINT_MESSAGES.missingRefreshToken, kind: 'input' })
        }
        try {
            const auth = await verifySignatureRequest({
                ...headers,
                rawBody: request.rawBody,
                clientIp: scope.clientIp,
            })
            scope.clientId = auth.client._id
            const grant = await refreshSession(refreshToken, readUserAgent(request.headers))
            return okResult(scope, action, grantPayload(grant))
        } catch (error) {
            guardAfterAuthFailure(scope.clientIp)
            throw error
        }
    }

    const token = readBearer(request.headers)

    if (path === ENDPOINTS.logout) {
        const auth = await verifySessionRequest({ sessionToken: token, action: null, account: null })
        scope.clientId = auth.client._id
        await revokeSession(auth.session._id)
        return okResult(scope, action, { revoked: true })
    }

    if (path === ENDPOINTS.devices) {
        const auth = await verifySessionRequest({ sessionToken: token, action: null, account: null })
        scope.clientId = auth.client._id
        const limit = parseLimitParam(request.query['limit'], 20, 100)
        const cursor = parsePositiveIntParam(request.query['cursor'], 'cursor')
        const devices = await listDevices(auth.client.group, limit, cursor)
        return okResult(scope, action, {
            devices: devices.map((device) => ({
                clientId: device.clientId,
                deviceName: device.deviceName,
                status: device.status,
                lastSeenAt: device.lastSeenAt,
                activeSessions: device.activeSessions,
            })),
            cursor: devices.length > 0 ? (devices[devices.length - 1]?.lastSeenAt ?? null) : null,
        })
    }

    const auth = await verifySessionRequest({ sessionToken: token, action: null, account: null })
    scope.clientId = auth.client._id
    const targetId = decodeURIComponent(path.slice(ENDPOINTS.devicesPrefix.length))
    if (targetId.length === 0) {
        throw new DeviceAuthError({ code: 'BAD_REQUEST', message: ENDPOINT_MESSAGES.missingClientId, kind: 'input' })
    }
    const devices = await listDevices(auth.client.group, 100, null)
    if (!devices.some((device) => device.clientId === targetId)) {
        throw new DeviceAuthError({ code: 'AUTH_FORBIDDEN', message: ENDPOINT_MESSAGES.clientNotInGroup, kind: 'authz' })
    }
    await disableClient(targetId)
    return okResult(scope, action, { revokedClientId: targetId })
}

/** 失败归一：设备鉴权错误保留状态，其余统一 500 */
function fallbackFailure(error: unknown, scope: DeviceAuthScope): NormalizedFailure<DeviceAuthPayload> {
    const action = scope.action
    if (error instanceof DeviceAuthError) {
        return {
            status: error.status,
            payload: failEnvelope<Record<string, unknown>, string>(scope.requestId, action, {
                code: error.code,
                errcode: null,
                message: error.message,
                retryable: error.retryable,
                ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }),
            }, buildMeta(scope)),
        }
    }
    if (error instanceof HttpInputError) {
        return {
            status: error.status,
            payload: failEnvelope<Record<string, unknown>, string>(scope.requestId, action, {
                code: error.status === 405 ? 'METHOD_NOT_ALLOWED' : 'BAD_REQUEST',
                errcode: null,
                message: error.message,
                retryable: false,
            }, buildMeta(scope)),
        }
    }
    return {
        status: 500,
        payload: failEnvelope<Record<string, unknown>, string>(scope.requestId, action, {
            code: 'INTERNAL_ERROR',
            errcode: null,
            message: ENDPOINT_MESSAGES.internal,
            retryable: false,
        }, buildMeta(scope)),
    }
}

/** 错误归一器 */
const normalizeError = createEnvelopeNormalizer<DeviceAuthPayload, DeviceAuthScope>({
    mapError: (error, scope): NormalizedFailure<DeviceAuthPayload> => fallbackFailure(error, scope),
    fallback: (error, scope): NormalizedFailure<DeviceAuthPayload> => fallbackFailure(error, scope),
})

/** 设备鉴权 HTTP 入口：由统一入口按路径分发 */
export const authHandler = createHttpFunction<DeviceAuthScope, DeviceAuthPayload>({
    createScope,
    createRequestId,
    pathPrefix: API_PREFIX,
    dispatch,
    normalizeError,
    onCompleted: ({ scope, result }): void => {
        logRequest({
            requestId: scope.requestId,
            status: result.status,
            ok: result.payload.ok,
            durationMs: Date.now() - scope.startedAt,
            errorCode: result.payload.error?.code ?? null,
        })
    },
})
