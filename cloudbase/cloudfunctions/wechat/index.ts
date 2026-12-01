/**
 * 云函数入口：业务路由分发、统一响应包络、IP 两阶段编排、业务动作链路与顶层异常兜底。
 * 复用约定：HTTP 适配、请求解析、安全响应头、请求方法校验、Bearer 解析与 UA 裁剪，以及
 * 「守卫 → 分发 → 错误归一 → 日志」时序统一由 `cloudbase/middleware` 承载，本文件只声明
 * 作用域、守卫与业务分发；11 个端点仍经同一 `renderResponse` 出口，六字段恒定；业务动作复用
 * `/v1/invoke` 单入口，按「鉴权 → 幂等键 → 令牌桶 → 熔断 → 配额 → 占位 → 转发」顺序编排。
 * 关键约束：本文件不直接调上游、不直接读集合（只经 lib 模块）；`X-Wx-Action` 仅作日志标记，
 * 路由与授权一律以 body 的 `action` 为准；已认证请求不进入 IP 阶段二。
 */
import { allowedMethodsFor } from './api'
import { isKnownAction, listActions, resolveAction } from './lib/actionRegistry'
import {
    claimIdempotency,
    completeIdempotency,
    consumeQuota,
    failIdempotency,
    normalizeIdempotencyKey,
    releaseQuota,
    resolveQuotaTier,
    takeRateToken,
} from './lib/admission'
import { verifySessionRequest, verifySignatureRequest } from './lib/authentication'
import { assertCircuitClosed, recordCircuitFailure, recordCircuitSuccess } from './lib/circuit'
import { ConfigInvalidError, ConfigMissingError, getConfig } from './lib/config'
import { ACCOUNT_PATTERN } from './lib/constants'
import { CryptoFormatError, createRequestId, digestPrefix, sha256Hex } from './lib/crypto'
import { API_PREFIX, ENDPOINTS } from './lib/endpoints'
import { ProxyError, authForbidden, badRequest, internalError, payloadTooLarge } from './lib/errors'
import { forwardRequest } from './lib/forward'
import {
    addNameEntry,
    guardAfterAuthFailure,
    guardBeforeAuth,
    listNameEntries,
    removeNameEntry,
    resolveClientIp,
} from './lib/ipPolicy'
import { flushLogs, logAlert, logEvent, logRequest } from './lib/logger'
import { MSG } from './lib/messageTexts'
import { StoreUnavailableError, getAccount, upsertAccountProfile } from './lib/repository'
import { createSession, disableClient, listDevices, pairDevice, refreshSession, revokeSession } from './lib/session'
import type {
    AuthContext,
    ErrorCode,
    ProxyRequest,
    ProxyResponse,
    ProxyResponseMeta,
    SessionAuthContext,
} from './types'
import {
    assertMethodAllowed,
    createBodySizeGuard,
    createHttpFunction,
    type CloudFunctionRequest,
    type DispatchResult,
    extractBearerToken,
    HttpInputError,
    parseJsonObject,
    parseLimitParam,
    parsePositiveIntParam,
    readUserAgent,
    type ScopeSeed,
} from '../../middleware'
import { failEnvelope, okEnvelope } from '../../shared/envelope'

/** 请求范围：贯穿本次调用的可变上下文，供日志与响应 meta 使用 */
interface RequestScope {
    readonly requestId: string
    readonly startedAt: number
    clientIp: string | null
    clientId: string | null
    account: string | null
    action: string | null
    actionMismatch: boolean
    bodyBytes: number
    bodyDigest: string
    attempts: number
    tokenRefreshed: boolean
}

/** 组装成功响应：包络由 shared 统一构造，入口不再手写六字段 */
function okResult(requestId: string, action: string | null, data: Record<string, unknown> | null, meta: ProxyResponseMeta): DispatchResult<ProxyResponse> {
    return { status: 200, payload: okEnvelope<Record<string, unknown> | null, ErrorCode>(requestId, data, meta, action) }
}

/** 组装失败响应：状态码取自业务错误，包络同样由 shared 构造 */
function failResult(requestId: string, action: string | null, error: ProxyError, meta: ProxyResponseMeta): DispatchResult<ProxyResponse> {
    return {
        status: error.status,
        payload: failEnvelope<Record<string, unknown>, ErrorCode>(requestId, action, error.toPayload(), meta),
    }
}

/** 把任意异常归一到 ProxyError：配置与存储故障各有专属错误码 */
function toProxyError(error: unknown): ProxyError {
    if (error instanceof ProxyError) {
        return error
    }
    if (error instanceof ConfigMissingError || error instanceof ConfigInvalidError) {
        return new ProxyError({ code: 'CONFIG_MISSING', message: MSG.common.configMissing })
    }
    if (error instanceof CryptoFormatError) {
        return new ProxyError({ code: 'CONFIG_MISSING', message: MSG.common.configFormat })
    }
    if (error instanceof StoreUnavailableError) {
        return internalError(MSG.common.storeUnavailable)
    }
    // 中间件校验层统一抛 HttpInputError：体积超限 413、方法不允许 405，其余按 400 参数错误处理
    if (error instanceof HttpInputError) {
        if (error.status === 405) {
            return new ProxyError({ code: 'METHOD_NOT_ALLOWED', message: error.message })
        }
        return error.status === 413 ? payloadTooLarge(error.message) : badRequest(error.message)
    }
    return internalError(MSG.common.internal)
}

/** 读取 Bearer 令牌：语法解析由中间件承担，这里只把「缺失」与「畸形」映射为业务错误 */
function readBearerToken(headers: Record<string, string>): string {
    const authorization = headers['authorization']
    if (authorization === undefined) {
        throw new ProxyError({ code: 'AUTH_INVALID', message: MSG.common.missingAuthorization })
    }
    const token = extractBearerToken(authorization)
    if (token === null) {
        throw new ProxyError({ code: 'AUTH_INVALID', message: MSG.common.badAuthorization })
    }
    return token
}

/** 是否携带任一凭据头：决定该请求能否进入 IP 阶段二 */
function hasCredentialHeader(headers: Record<string, string>): boolean {
    return (
        headers['authorization'] !== undefined ||
        headers['x-wx-client-id'] !== undefined ||
        headers['x-wx-signature'] !== undefined
    )
}

/** 解析业务请求体：account / action / query / body / file 五字段 */
function parseProxyRequest(input: Record<string, unknown>, headers: Record<string, string>): ProxyRequest {
    const account = input['account']
    const action = input['action']
    if (typeof account !== 'string' || !ACCOUNT_PATTERN.test(account)) {
        throw badRequest(MSG.common.accountPattern)
    }
    if (typeof action !== 'string' || action.length === 0) {
        throw badRequest(MSG.common.missingAction)
    }

    const rawQuery = input['query']
    const query: Record<string, string> = {}
    if (rawQuery !== undefined && rawQuery !== null) {
        if (typeof rawQuery !== 'object' || Array.isArray(rawQuery)) {
            throw badRequest(MSG.common.queryNotObject)
        }
        for (const [key, value] of Object.entries(rawQuery)) {
            if (key === 'access_token') {
                throw badRequest(MSG.common.tokenInQueryRejected)
            }
            if (typeof value === 'string') {
                query[key] = value
            } else if (typeof value === 'number' || typeof value === 'boolean') {
                query[key] = String(value)
            }
        }
    }

    const rawBody = input['body']
    let body: Record<string, unknown> | null = null
    if (rawBody !== undefined && rawBody !== null) {
        if (typeof rawBody !== 'object' || Array.isArray(rawBody)) {
            throw badRequest(MSG.common.bodyNotObject)
        }
        body = rawBody as Record<string, unknown>
    }

    const rawFile = input['file']
    let file: ProxyRequest['file'] = null
    if (rawFile !== undefined && rawFile !== null) {
        if (typeof rawFile !== 'object' || Array.isArray(rawFile)) {
            throw badRequest(MSG.common.fileNotObject)
        }
        const candidate = rawFile as Record<string, unknown>
        const name = candidate['name']
        const mime = candidate['mime']
        const dataBase64 = candidate['dataBase64']
        if (typeof name !== 'string' || typeof mime !== 'string' || typeof dataBase64 !== 'string') {
            throw badRequest(MSG.common.fileFields)
        }
        file = { name, mime, dataBase64 }
    }

    const headerAction = headers['x-wx-action']
    if (headerAction !== undefined && headerAction !== action) {
        // 仅记录不一致，不因此拒绝：拒绝会让一个纯日志字段变成新的错误来源
        headers['x-wx-action-mismatch'] = 'true'
    }

    return { account, action, query, body, file }
}

/** 校验 owner 角色：访问控制端点只允许同组 owner 调用 */
function assertOwner(auth: AuthContext): void {
    if (auth.client.role !== 'owner') {
        throw authForbidden(MSG.common.ownerOnly)
    }
}

/** 账号同步文案字段上限：与项目侧输入约束一致，超长即拒绝而不是静默截断 */
const ACCOUNT_SYNC_TEXT_LIMIT = 100
const ACCOUNT_SYNC_SHORT_LIMIT = 32

/**
 * 读取账号同步的文案字段：缺省与 null 一律归一为空串，非字符串或超长返回 null 由调用方拒绝。
 * 关键约束：只做类型与长度收窄，不在这里做业务枚举校验，账号类型与状态的语义由项目侧维护。
 */
function readSyncText(value: unknown, limit: number): string | null {
    if (value === undefined || value === null) {
        return ''
    }
    if (typeof value !== 'string') {
        return null
    }
    const trimmed = value.trim()
    return trimmed.length > limit ? null : trimmed
}

/**
 * 平台回写的可用动作范围：客户端授权与已登记动作表的交集。
 * 关键约束：客户端 actions 含 '*' 表示全部放开；结果只含动作名，不带任何上游路径。
 */
function readClientActionScope(client: { readonly actions: readonly string[] }): string[] {
    const isAllowAll = client.actions.includes('*')
    return listActions()
        .map((item) => item.name)
        .filter((name) => isAllowAll || client.actions.includes(name))
}

/** 鉴权失败后调用 IP 阶段二：命中黑名单或触发硬封时抛 403，否则抛出原鉴权失败 */
async function applyAuthFailureGate(scope: RequestScope, error: unknown, isPairing: boolean): Promise<never> {
    if (error instanceof ProxyError && error.kind !== 'auth' && error.kind !== 'authz') {
        throw error
    }
    const kind = isPairing ? 'pairing' : 'signature'
    await guardAfterAuthFailure(scope.clientIp, kind)
    throw toProxyError(error)
}

/** 分发请求 */
async function dispatch(
    method: string,
    path: string,
    headers: Record<string, string>,
    query: Record<string, string>,
    rawBody: string,
    scope: RequestScope,
): Promise<DispatchResult<ProxyResponse>> {
    if (path === ENDPOINTS.pair) {
        assertMethodAllowed(method, allowedMethodsFor(ENDPOINTS.pair), MSG.common.methodPost)
        const body = parseJsonObject(rawBody)
        const pairingCode = body['pairingCode']
        const deviceName = body['deviceName']
        if (typeof pairingCode !== 'string' || typeof deviceName !== 'string') {
            throw badRequest(MSG.common.pairingFields)
        }
        let result
        try {
            result = await pairDevice(pairingCode, deviceName)
        } catch (error) {
            return applyAuthFailureGate(scope, error, true)
        }
        scope.clientId = result.clientId
        return okResult(scope.requestId, null, {
            clientId: result.clientId,
            clientSecret: result.clientSecret,
            accountHints: [...result.accountHints],
        }, { attempts: 0, durationMs: Date.now() - scope.startedAt })
    }

    if (path === ENDPOINTS.session) {
        assertMethodAllowed(method, allowedMethodsFor(ENDPOINTS.session), MSG.common.methodPost)
        const auth = await verifySignature(scope, headers, rawBody)
        scope.clientId = auth.client._id
        const grant = await createSession(auth.client._id, auth.client.deviceId, readUserAgent(headers))
        return okResult(scope.requestId, null, {
            sessionToken: grant.sessionToken,
            sessionExpiresIn: grant.sessionExpiresIn,
            refreshToken: grant.refreshToken,
            refreshExpiresIn: grant.refreshExpiresIn,
        }, { attempts: 0, durationMs: Date.now() - scope.startedAt })
    }

    if (path === ENDPOINTS.refresh) {
        assertMethodAllowed(method, allowedMethodsFor(ENDPOINTS.refresh), MSG.common.methodPost)
        const auth = await verifySignature(scope, headers, rawBody)
        scope.clientId = auth.client._id
        const body = parseJsonObject(rawBody)
        const refreshToken = body['refreshToken']
        if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
            throw badRequest(MSG.common.missingRefreshToken)
        }
        const grant = await refreshSession(refreshToken, readUserAgent(headers))
        return okResult(scope.requestId, null, {
            sessionToken: grant.sessionToken,
            sessionExpiresIn: grant.sessionExpiresIn,
            refreshToken: grant.refreshToken,
            refreshExpiresIn: grant.refreshExpiresIn,
        }, { attempts: 0, durationMs: Date.now() - scope.startedAt })
    }

    if (path === ENDPOINTS.logout) {
        assertMethodAllowed(method, allowedMethodsFor(ENDPOINTS.logout), MSG.common.methodPost)
        const auth = await verifySession(scope, headers, null, null)
        await revokeSession(auth.session._id)
        return okResult(scope.requestId, null, { revoked: true }, { attempts: 0, durationMs: Date.now() - scope.startedAt })
    }

    if (path === ENDPOINTS.devices) {
        assertMethodAllowed(method, allowedMethodsFor(ENDPOINTS.devices), MSG.common.methodGet)
        const auth = await verifySession(scope, headers, null, null)
        const limit = parseLimitParam(query['limit'], 20, 100)
        const cursor = parsePositiveIntParam(query['cursor'], 'cursor')
        const devices = await listDevices(auth.client.group, limit, cursor)
        return okResult(scope.requestId, null, {
            devices: devices.map((device) => ({
                clientId: device.clientId,
                deviceName: device.deviceName,
                status: device.status,
                lastSeenAt: device.lastSeenAt,
                activeSessions: device.activeSessions,
            })),
            cursor: devices.length > 0 ? (devices[devices.length - 1]?.lastSeenAt ?? null) : null,
        }, { attempts: 0, durationMs: Date.now() - scope.startedAt })
    }

    if (path.startsWith(ENDPOINTS.devicesPrefix)) {
        assertMethodAllowed(method, allowedMethodsFor(ENDPOINTS.devicesPrefix), MSG.common.methodDelete)
        const auth = await verifySession(scope, headers, null, null)
        const targetId = decodeURIComponent(path.slice(ENDPOINTS.devicesPrefix.length))
        if (targetId.length === 0) {
            throw badRequest(MSG.common.missingClientId)
        }
        const devices = await listDevices(auth.client.group, 100, null)
        const isSameGroup = devices.some((device) => device.clientId === targetId)
        if (!isSameGroup) {
            throw authForbidden(MSG.common.clientNotInGroup)
        }
        await disableClient(targetId)
        return okResult(scope.requestId, null, { revokedClientId: targetId }, { attempts: 0, durationMs: Date.now() - scope.startedAt })
    }

    if (path === ENDPOINTS.accountsSync) {
        assertMethodAllowed(method, allowedMethodsFor(ENDPOINTS.accountsSync), MSG.common.methodPost)
        const auth = await verifySession(scope, headers, null, null)
        const body = parseJsonObject(rawBody)
        const alias = body['alias']
        if (typeof alias !== 'string' || !ACCOUNT_PATTERN.test(alias)) {
            throw badRequest(MSG.accounts.badAlias)
        }
        const displayName = readSyncText(body['displayName'], ACCOUNT_SYNC_TEXT_LIMIT)
        if (displayName === null || displayName.length === 0) {
            throw badRequest(MSG.accounts.badDisplayName)
        }
        const accountType = readSyncText(body['accountType'], ACCOUNT_SYNC_SHORT_LIMIT)
        const defaultAuthor = readSyncText(body['defaultAuthor'], ACCOUNT_SYNC_TEXT_LIMIT)
        const remark = readSyncText(body['remark'], ACCOUNT_SYNC_TEXT_LIMIT)
        const accountStatus = readSyncText(body['status'], ACCOUNT_SYNC_SHORT_LIMIT)
        if (accountType === null || defaultAuthor === null || remark === null || accountStatus === null) {
            throw badRequest(MSG.accounts.badField)
        }
        // 只有平台已登记且启用的账号才允许同步：未登记意味着密钥缺失，回写动作范围会造成「看似可用」
        const accountRead = await getAccount(alias)
        if (accountRead.record === null) {
            throw badRequest(MSG.accounts.notRegistered(alias))
        }
        if (accountRead.record.status !== 'active') {
            throw authForbidden(MSG.accounts.disabled(alias))
        }
        const actionScope = readClientActionScope(auth.client)
        const profile = await upsertAccountProfile(
            alias,
            {
                displayName,
                accountType,
                verified: body['verified'] === true,
                defaultAuthor,
                remark,
                accountStatus,
                actionScope,
            },
            auth.client._id,
            Date.now(),
        )
        await logEvent({
            eventType: 'audit',
            requestId: scope.requestId,
            clientId: auth.client._id,
            account: alias,
            action: MSG.accounts.synced,
            clientIp: scope.clientIp,
            detail: accountStatus,
        })
        return okResult(scope.requestId, null, {
            alias: profile._id,
            actionScope: [...profile.actionScope],
            accountStatus: profile.accountStatus,
            syncedAt: profile.syncedAt,
        }, { attempts: 0, durationMs: Date.now() - scope.startedAt })
    }

    if (path === ENDPOINTS.actions) {
        assertMethodAllowed(method, allowedMethodsFor(ENDPOINTS.actions), MSG.common.methodGet)
        await verifySession(scope, headers, null, null)
        return okResult(scope.requestId, null, { actions: listActions().map((item) => ({ ...item, params: [...item.params] })) }, {
            attempts: 0,
            durationMs: Date.now() - scope.startedAt,
        })
    }

    if (path === ENDPOINTS.ips) {
        assertMethodAllowed(method, allowedMethodsFor(ENDPOINTS.ips), MSG.common.methodGetOrPost)
        const auth = await verifySession(scope, headers, null, null)
        assertOwner(auth)
        if (method === 'GET') {
            const level = query['level'] === 'allow' ? 'allow' : 'block'
            const limit = parseLimitParam(query['limit'], 20, 100)
            const cursor = parsePositiveIntParam(query['cursor'], 'cursor')
            const entries = await listNameEntries(level, limit, cursor)
            return okResult(scope.requestId, null, {
                entries: entries.map((entry) => ({ ...entry })),
                cursor: entries.length > 0 ? (entries[entries.length - 1]?.lastSeenAt ?? null) : null,
            }, { attempts: 0, durationMs: Date.now() - scope.startedAt })
        }
        if (method === 'POST') {
            const body = parseJsonObject(rawBody)
            const ip = body['ip']
            const level = body['level']
            const reason = body['reason']
            const durationSeconds = body['durationSeconds']
            if (typeof ip !== 'string' || (level !== 'allow' && level !== 'block')) {
                throw badRequest(MSG.common.ipAndLevel)
            }
            const normalizedDuration =
                typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && durationSeconds > 0
                    ? Math.floor(durationSeconds)
                    : null
            try {
                await addNameEntry(ip, level, normalizedDuration, typeof reason === 'string' ? reason : '')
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
                action: MSG.audit.addIps(level),
                clientIp: scope.clientIp,
                detail: typeof reason === 'string' ? reason : '',
            })
            return okResult(scope.requestId, null, { applied: true }, { attempts: 0, durationMs: Date.now() - scope.startedAt })
        }
    }

    if (path.startsWith(ENDPOINTS.ipsPrefix)) {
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

    if (path === ENDPOINTS.invoke) {
        assertMethodAllowed(method, allowedMethodsFor(ENDPOINTS.invoke), MSG.common.invokePost)
        return handleInvoke(headers, rawBody, scope)
    }

    throw new ProxyError({ code: 'NOT_FOUND', message: MSG.common.pathNotFound })
}

/** A 类签名鉴权：失败时进入 IP 阶段二 */
async function verifySignature(scope: RequestScope, headers: Record<string, string>, rawBody: string): Promise<AuthContext> {
    const clientId = headers['x-wx-client-id'] ?? ''
    const timestamp = headers['x-wx-timestamp'] ?? ''
    const nonce = headers['x-wx-nonce'] ?? ''
    const signature = headers['x-wx-signature'] ?? ''
    try {
        const auth = await verifySignatureRequest({
            clientId,
            timestamp,
            nonce,
            signature,
            rawBody,
            clientIp: scope.clientIp,
        })
        scope.clientId = auth.client._id
        if (auth.isConfigIllegal) {
            await logAlert(scope.requestId, MSG.alert.wildcard(auth.client._id), {
                clientId: auth.client._id,
                clientIp: scope.clientIp,
            })
        }
        return auth
    } catch (error) {
        return applyAuthFailureGate(scope, error, false)
    }
}

/** B 类会话鉴权：失败时进入 IP 阶段二 */
async function verifySession(
    scope: RequestScope,
    headers: Record<string, string>,
    action: string | null,
    account: string | null,
): Promise<SessionAuthContext> {
    try {
        const token = readBearerToken(headers)
        const auth = await verifySessionRequest({ sessionToken: token, action, account })
        scope.clientId = auth.client._id
        if (auth.isConfigIllegal) {
            await logAlert(scope.requestId, MSG.alert.wildcard(auth.client._id), {
                clientId: auth.client._id,
                clientIp: scope.clientIp,
            })
        }
        return auth
    } catch (error) {
        return applyAuthFailureGate(scope, error, false)
    }
}

/** 业务入口：动作解析 → 鉴权 → 幂等键 → 限流 → 熔断 → 配额 → 占位 → 转发 → 写回 */
async function handleInvoke(headers: Record<string, string>, rawBody: string, scope: RequestScope): Promise<DispatchResult<ProxyResponse>> {
    const body = parseJsonObject(rawBody)
    const request = parseProxyRequest(body, headers)
    scope.account = request.account
    scope.action = request.action
    scope.actionMismatch = headers['x-wx-action-mismatch'] === 'true'

    const actionRule = resolveAction(request.action)
    if (actionRule === null || !isKnownAction(request.action)) {
        // 未登记动作只记日志与计数，不升级为 IP 封禁
        await logAlert(scope.requestId, MSG.alert.unknownAction(request.action), {
            clientId: scope.clientId,
            account: request.account,
            action: request.action,
            clientIp: scope.clientIp,
        })
        throw new ProxyError({ code: 'ACTION_UNKNOWN', message: MSG.common.actionUnknown })
    }

    const auth = await verifySession(scope, headers, request.action, request.account)
    if (auth.isDegraded) {
        await logAlert(scope.requestId, MSG.alert.degraded, {
            clientId: auth.client._id,
            account: request.account,
            action: request.action,
            clientIp: scope.clientIp,
        })
        if (!actionRule.idempotent || actionRule.write) {
            throw internalError(MSG.common.storeWritePaused)
        }
    }

    const idempotencyKey = normalizeIdempotencyKey(actionRule, headers['x-wx-idempotency-key'] ?? null)
    takeRateToken(auth.client)
    if (!auth.isDegraded) {
        await assertCircuitClosed(request.account, request.action)
        const tier = resolveQuotaTier(actionRule)
        await consumeQuota(auth.client, tier, idempotencyKey)
    }

    const accountRead = await getAccount(request.account)
    if (accountRead.record === null) {
        throw badRequest(MSG.common.accountNotRegistered(request.account))
    }
    if (accountRead.record.status !== 'active') {
        throw authForbidden(MSG.common.accountDisabled(request.account))
    }

    const idempotency =
        idempotencyKey === null
            ? null
            : await claimIdempotency(auth.client, request.action, idempotencyKey, scope.requestId)
    if (idempotency !== null && idempotency.kind === 'replay') {
        return okResult(scope.requestId, request.action, idempotency.replayData, {
            attempts: 0,
            durationMs: Date.now() - scope.startedAt,
            replayed: true,
        })
    }
    if (idempotency !== null && idempotency.kind === 'conflict') {
        throw new ProxyError({
            code: 'IDEMPOTENT_INFLIGHT',
            message: MSG.common.inviteHint,
            retryable: true,
            retryAfterSeconds: idempotency.retryAfterSeconds,
            kind: 'idempotency',
        })
    }

    const tier = resolveQuotaTier(actionRule)
    try {
        const outcome = await forwardRequest(actionRule, request, accountRead.record)
        scope.attempts = outcome.attempts
        scope.tokenRefreshed = outcome.tokenRefreshed
        await recordCircuitSuccess(request.account, request.action)
        if (idempotency !== null) {
            await completeIdempotency(idempotency.recordId, outcome.result.data, actionRule.replayFields)
        }
        const data: Record<string, unknown> = outcome.result.binaryBase64 === null
            ? (outcome.result.data ?? {})
            : { contentType: outcome.result.contentType, base64: outcome.result.binaryBase64 }
        const meta: ProxyResponseMeta = {
            attempts: outcome.attempts,
            durationMs: Date.now() - scope.startedAt,
            ...(outcome.tokenRefreshed ? { tokenRefreshed: true } : {}),
            ...(outcome.result.binaryBase64 === null ? {} : { binary: true }),
        }
        return okResult(scope.requestId, request.action, data, meta)
    } catch (error) {
        const proxyError = toProxyError(error)
        if (idempotency !== null) {
            await failIdempotency(idempotency.recordId, proxyError.code)
        }
        await releaseQuota(auth.client, tier, idempotencyKey)
        await recordCircuitFailure(request.account, request.action, proxyError.errcode, proxyError.kind === 'network' ? 'uncertain' : 'delivered')
        return failResult(scope.requestId, request.action, proxyError, {
            attempts: scope.attempts,
            durationMs: Date.now() - scope.startedAt,
            ...(scope.tokenRefreshed ? { tokenRefreshed: true } : {}),
        })
    }
}

/** 创建业务作用域：只填初始值，来源 IP / 请求体体积与摘要由入口工厂回填 */
function createRequestScope(seed: ScopeSeed): RequestScope {
    return {
        requestId: seed.requestId,
        startedAt: seed.startedAt,
        clientIp: null,
        clientId: null,
        account: null,
        action: null,
        actionMismatch: false,
        bodyBytes: 0,
        bodyDigest: '',
        attempts: 0,
        tokenRefreshed: false,
    }
}

/** 分发适配：把归一化请求摊平给业务 dispatch，保持既有路由签名不变 */
async function dispatchRequest(request: CloudFunctionRequest, scope: RequestScope): Promise<DispatchResult<ProxyResponse>> {
    return dispatch(request.method, request.path, request.headers, request.query, request.rawBody, scope)
}

/** 云函数入口：HTTP 层编排交给中间件工厂，本函数只声明作用域、守卫、分发与错误映射 */
export const main = createHttpFunction<RequestScope, ProxyResponse>({
    pathPrefix: API_PREFIX,
    createScope: createRequestScope,
    createRequestId,
    digestBody: (rawBody) => digestPrefix(sha256Hex(rawBody)),
    resolveClientIp: (event) => resolveClientIp(event),
    // 响应渲染发生在异常归一之后，仍会求值该回调：配置缺失时必须降级为空数组，
    // 让错误经 normalizeError 映射为 CONFIG_MISSING 六字段响应，而不是让 handler 直接 reject
    corsOrigins: (): readonly string[] => {
        try {
            return getConfig().corsOrigins
        } catch {
            return []
        }
    },
    guards: [
        createBodySizeGuard<RequestScope>((): number => getConfig().maxBodyBytes),
        async (request, scope): Promise<void> => {
            await guardBeforeAuth(scope.clientIp, hasCredentialHeader(request.headers))
        },
    ],
    dispatch: dispatchRequest,
    normalizeError: (error, scope): DispatchResult<ProxyResponse> => {
        const proxyError = toProxyError(error)
        return failResult(scope.requestId, scope.action, proxyError, {
            attempts: scope.attempts,
            durationMs: Date.now() - scope.startedAt,
            ...(scope.tokenRefreshed ? { tokenRefreshed: true } : {}),
        })
    },
    resolveResponseHeaders: (result): Record<string, string> | undefined => {
        const retryAfterSeconds = result.payload.error?.retryAfterSeconds
        return retryAfterSeconds === undefined ? undefined : { 'Retry-After': String(retryAfterSeconds) }
    },
    onCompleted: ({ scope, result }) => {
        logRequest({
            requestId: scope.requestId,
            eventType: 'request',
            clientId: scope.clientId,
            account: scope.account,
            action: scope.action,
            ok: result.payload.ok,
            errcode: result.payload.error?.errcode ?? null,
            errorCode: result.payload.error?.code ?? null,
            httpStatus: result.status,
            durationMs: Date.now() - scope.startedAt,
            attempts: scope.attempts,
            tokenRefreshed: scope.tokenRefreshed,
            bodyBytes: scope.bodyBytes,
            bodyDigest: scope.bodyDigest,
            clientIp: scope.clientIp,
            actionMismatch: scope.actionMismatch,
            detail: null,
            createdAt: Date.now(),
        })
        void flushLogs()
    },
})

/** 统一响应出口由中间件提供，此处重导出以保持既有引用路径与测试入口不变 */
export { renderResponse } from '../../middleware'
