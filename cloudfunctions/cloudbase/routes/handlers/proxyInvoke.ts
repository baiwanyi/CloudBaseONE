/**
 * 链式代理业务调用：在 cloudbase 侧完成会话校验、治理前置、票据签发与治理状态写回。
 * 复用约定：会话校验复用 wechat-auth 的验签服务，治理工厂复用 lib/governance，票据与包络
 * 分别来自 middleware 与 shared；上游调用只走公网网关 fetch，不依赖函数间调用通道。
 * 关键约束：票据绑定原始报文摘要与来源 IP，不携带任何密钥；治理写回失败走副作用降级，
 * 不阻断响应；幂等重放不调用上游，也不重复扣减配额。
 */
import type { CircuitFailureKind, CloudFunctionRequest, DispatchResult, QuotaManager, QuotaTier } from '../../../../packages/runtime/src/middleware'
import type { ActionRule } from '../../../../packages/runtime/src/shared/action-registry'
import type { Envelope, EnvelopeMeta } from '../../../../packages/runtime/src/shared/envelope'
import type { ClientRecord } from '../../../../packages/wechat-auth/src'
import type { CloudbaseFunctionConfig } from '../../lib/config'
import type { Governance } from '../../lib/governance'
import type { RoutePayload, RouteScope } from '../../lib/response'
import {
    digestPrefix,
    extractBearerToken,
    isRecord,
    issueInternalTicket,
    parseJsonObject,
    runSideEffectSafely,
    sha256Hex,
} from '../../../../packages/runtime/src/middleware'
import { resolveAction } from '../../../../packages/runtime/src/shared/action-registry'
import { failEnvelope, okEnvelope } from '../../../../packages/runtime/src/shared/envelope'
import { DeviceAuthError } from '../../../../packages/wechat-auth/src'
import { getConfig } from '../../lib/config'
import { verifySessionRequest } from '../../lib/deviceAuth'
import { circuitScopes, createGovernance } from '../../lib/governance'
import { GovernanceError } from '../../lib/governance-errors'
import { resolveClientIp } from '../../lib/ipGuard'
import { createStore } from '../../lib/store'

/** 客户端上传载荷 */
interface UploadPayload {
    readonly name: string
    readonly mime: string
    readonly dataBase64: string
}

/** 代理请求：与 wechat 侧 invoke 的五字段契约一致 */
interface ProxyRequest {
    readonly account: string
    readonly action: string
    readonly query: Record<string, string>
    readonly body: Record<string, unknown> | null
    readonly file: UploadPayload | null
}

/** 上游包络：错误码为字符串，meta 携带治理写回所需的错误分类 */
type UpstreamEnvelope = Envelope<Record<string, unknown> | null, string>

/** 构造请求参数错误 */
function badRequest(message: string): DeviceAuthError {
    return new DeviceAuthError({ code: 'BAD_REQUEST', message })
}

/** 构造会话无效错误 */
function authInvalid(message: string): DeviceAuthError {
    return new DeviceAuthError({ code: 'AUTH_INVALID', message })
}

/** 内部票据请求头：wechat 侧验票守卫读取此字段 */
const TICKET_HEADER = 'x-wx-internal-ticket'

/** 原客户端 IP 传递头：避免 wechat 把 cloudbase 的出口 IP 当成票据来源 */
const CLIENT_IP_HEADER = 'x-wx-client-ip'

/** 上游超时：云函数 60 秒预算内预留 5 秒给治理写回 */
const UPSTREAM_TIMEOUT_MS = 55_000

/** 幂等键形状：与 wechat 侧 admission 的口径一致 */
const IDEMPOTENCY_KEY_PATTERN = /^[\x20-\x7E]{8,128}$/

/** 治理能力惰性单例：令牌桶与熔断缓存必须跨请求复用 */
let governanceInstance: Governance | null = null

/** 取得治理能力：配置与存储只在首次调用时装配 */
function getGovernance(config: CloudbaseFunctionConfig): Governance {
    if (governanceInstance === null) {
        governanceInstance = createGovernance(createStore(config))
    }
    return governanceInstance
}

/** 只读测试重置：清空实例内令牌桶与熔断缓存 */
export function resetProxyGovernanceForTest(): void {
    governanceInstance = null
}

/** 解析业务请求：account / action / query / body / file 五字段 */
function parseProxyRequest(input: Record<string, unknown>): ProxyRequest {
    const account = input['account']
    const action = input['action']
    if (typeof account !== 'string' || account.length === 0) {
        throw badRequest('缺少公众号账号')
    }
    if (typeof action !== 'string' || action.length === 0) {
        throw badRequest('缺少业务动作')
    }
    const rawQuery = input['query']
    const query: Record<string, string> = {}
    if (rawQuery !== undefined && rawQuery !== null) {
        if (!isRecord(rawQuery)) {
            throw badRequest('query 必须是对象')
        }
        for (const [key, value] of Object.entries(rawQuery)) {
            if (key === 'access_token') {
                throw badRequest('查询参数不允许携带 access_token')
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
        if (!isRecord(rawBody)) {
            throw badRequest('body 必须是对象')
        }
        body = rawBody
    }
    const rawFile = input['file']
    let file: ProxyRequest['file'] = null
    if (rawFile !== undefined && rawFile !== null) {
        if (!isRecord(rawFile)) {
            throw badRequest('file 必须是对象')
        }
        const name = rawFile['name']
        const mime = rawFile['mime']
        const dataBase64 = rawFile['dataBase64']
        if (typeof name !== 'string' || typeof mime !== 'string' || typeof dataBase64 !== 'string') {
            throw badRequest('上传载荷缺少 name / mime / dataBase64')
        }
        file = { name, mime, dataBase64 }
    }
    return { account, action, query, body, file }
}

/** 归一幂等键：非幂等写动作缺失即拒绝，只读动作忽略传入的键 */
function normalizeIdempotencyKey(action: ActionRule, rawKey: string | null): string | null {
    const trimmed = rawKey === null ? '' : rawKey.trim()
    if (trimmed.length === 0) {
        if (!action.idempotent && action.write) {
            throw new GovernanceError({ code: 'IDEMPOTENCY_KEY_REQUIRED', message: '该动作必须提供幂等键' })
        }
        return null
    }
    if (!IDEMPOTENCY_KEY_PATTERN.test(trimmed)) {
        throw new GovernanceError({ code: 'BAD_REQUEST', message: '幂等键格式无效' })
    }
    return action.write ? trimmed : null
}

/** 从 Bearer 头读取会话令牌并校验动作与账号授权 */
async function verifySession(request: CloudFunctionRequest, action: string, account: string): Promise<ClientRecord> {
    const authorization = request.headers['authorization']
    if (authorization === undefined) {
        throw authInvalid('缺少会话令牌')
    }
    const token = extractBearerToken(authorization)
    if (token === null) {
        throw authInvalid('会话令牌格式无效')
    }
    const auth = await verifySessionRequest({ sessionToken: token, action, account })
    return auth.client
}

/** 收窄上游包络：六字段与 meta 分类字段缺失即视为协议错误 */
export function readUpstreamEnvelope(raw: unknown): UpstreamEnvelope | null {
    if (!isRecord(raw)) {
        return null
    }
    const ok = raw['ok']
    const requestId = raw['requestId']
    if (typeof ok !== 'boolean' || typeof requestId !== 'string') {
        return null
    }
    const dataValue = raw['data']
    const errorValue = raw['error']
    let error: UpstreamEnvelope['error'] = null
    if (isRecord(errorValue)) {
        const code = errorValue['code']
        const errcode = errorValue['errcode']
        const message = errorValue['message']
        const retryable = errorValue['retryable']
        if (typeof code !== 'string' || typeof message !== 'string') {
            return null
        }
        error = {
            code,
            errcode: typeof errcode === 'number' ? errcode : null,
            message,
            retryable: retryable === true,
            ...(typeof errorValue['retryAfterSeconds'] === 'number'
                ? { retryAfterSeconds: errorValue['retryAfterSeconds'] }
                : {}),
        }
    }
    const metaValue = isRecord(raw['meta']) ? raw['meta'] : {}
    const attemptsValue = metaValue['attempts']
    const durationValue = metaValue['durationMs']
    const upstreamErrcode = metaValue['upstreamErrcode']
    const meta: EnvelopeMeta = {
        attempts: typeof attemptsValue === 'number' ? attemptsValue : 0,
        durationMs: typeof durationValue === 'number' ? durationValue : 0,
        ...(metaValue['tokenRefreshed'] === true ? { tokenRefreshed: true } : {}),
        ...(metaValue['replayed'] === true ? { replayed: true } : {}),
        ...(metaValue['binary'] === true ? { binary: true } : {}),
        ...(typeof metaValue['upstreamKind'] === 'string' ? { upstreamKind: metaValue['upstreamKind'] } : {}),
        ...(typeof upstreamErrcode === 'number' || upstreamErrcode === null
            ? { upstreamErrcode }
            : {}),
    }
    return {
        ok,
        requestId,
        action: typeof raw['action'] === 'string' ? raw['action'] : null,
        data: isRecord(dataValue) ? dataValue : null,
        error,
        meta,
    }
}

/** 上游错误分类映射到熔断分类：权限类合流，业务类不触发熔断 */
function toCircuitKind(kind: string | undefined): CircuitFailureKind {
    if (kind === 'network' || kind === 'quota' || kind === 'permission' || kind === 'business') {
        return kind
    }
    if (kind === 'auth' || kind === 'authz') {
        return 'permission'
    }
    return 'business'
}

/** 构造回传包络：requestId 使用本函数标识，meta 由上游结果合并本函数耗时 */
export function toDispatch(
    scope: RouteScope,
    status: number,
    envelope: UpstreamEnvelope,
): DispatchResult<RoutePayload<Record<string, unknown>>> {
    const meta: EnvelopeMeta = {
        attempts: envelope.meta.attempts,
        durationMs: Date.now() - scope.startedAt,
        ...(envelope.meta.tokenRefreshed === true ? { tokenRefreshed: true } : {}),
        ...(envelope.meta.replayed === true ? { replayed: true } : {}),
        ...(envelope.meta.binary === true ? { binary: true } : {}),
    }
    if (envelope.ok) {
        return {
            status,
            payload: okEnvelope<Record<string, unknown> | null, string>(
                scope.requestId,
                envelope.data,
                meta,
                scope.action,
            ),
        }
    }
    const failure = envelope.error ?? {
        code: 'INTERNAL_ERROR',
        errcode: null,
        message: '上游响应缺少错误详情',
        retryable: false,
    }
    return {
        status,
        payload: failEnvelope<Record<string, unknown>, string>(scope.requestId, scope.action, failure, meta),
    }
}

/** 治理写回：幂等、配额与熔断各自降级，任一项失败都不影响主响应 */
async function writeBack(args: {
    readonly governance: Governance
    readonly quota: QuotaManager
    readonly scopes: readonly string[]
    readonly tier: QuotaTier
    readonly idempotencyKey: string | null
    readonly recordId: string
    readonly action: string
    readonly ok: boolean
    readonly data: Record<string, unknown> | null
    readonly errorCode: string | null
    readonly upstreamKind: string | undefined
    readonly upstreamErrcode: number | null
}): Promise<void> {
    if (args.ok) {
        await runSideEffectSafely('幂等状态完成', () =>
            args.governance.idempotency.complete(args.recordId, args.action, args.data ?? {}),
        )
        await runSideEffectSafely('熔断状态成功', () => args.governance.circuit.success(args.scopes))
        return
    }
    await runSideEffectSafely('幂等状态失败', () =>
        args.governance.idempotency.fail(args.recordId, args.errorCode ?? 'INTERNAL_ERROR'),
    )
    await runSideEffectSafely('配额回滚', () => args.quota.release(args.tier, args.idempotencyKey))
    await runSideEffectSafely('熔断状态失败', () =>
        args.governance.circuit.failure(args.scopes, args.upstreamErrcode, toCircuitKind(args.upstreamKind)),
    )
}

/** 执行一次经过 cloudbase 治理的公众号业务调用 */
export async function handleProxyInvoke(
    request: CloudFunctionRequest,
    scope: RouteScope,
): Promise<DispatchResult<RoutePayload<Record<string, unknown>>>> {
    const config = getConfig()
    scope.clientIp = resolveClientIp(request.event, config)
    const parsed = parseProxyRequest(parseJsonObject(request.rawBody))
    scope.account = parsed.account
    scope.action = parsed.action

    const client = await verifySession(request, parsed.action, parsed.account)
    scope.clientId = client._id
    const actionRule = resolveAction(parsed.action)
    if (actionRule === null) {
        throw new GovernanceError({ code: 'ACTION_UNKNOWN', message: '未知的业务动作' })
    }

    const governance = getGovernance(config)
    const idempotencyKey = normalizeIdempotencyKey(actionRule, request.headers['x-wx-idempotency-key'] ?? null)
    const tier = governance.resolveTier(actionRule)
    const quota = governance.quota(client._id, client.dailyQuota)
    const scopes = circuitScopes(parsed.account, parsed.action)

    governance.limiter.take(client._id, client.qps, client.burst)
    await governance.circuit.assertClosed(scopes)
    await quota.consume(tier, idempotencyKey)

    const claim = await governance.idempotency.claim(client._id, parsed.action, idempotencyKey, scope.requestId)
    if (claim === null) {
        throw new GovernanceError({ code: 'BAD_REQUEST', message: '该动作必须提供幂等键' })
    }
    if (claim.kind === 'replay') {
        return toDispatch(scope, 200, {
            ok: true,
            requestId: scope.requestId,
            action: scope.action,
            data: claim.data,
            error: null,
            meta: { attempts: 0, durationMs: Date.now() - scope.startedAt, replayed: true },
        })
    }
    if (claim.kind === 'conflict') {
        throw new GovernanceError({
            code: 'IDEMPOTENT_INFLIGHT',
            message: '同一请求正在处理中',
            retryable: true,
            retryAfterSeconds: claim.retryAfterSeconds,
        })
    }

    const ticket = issueInternalTicket({
        secret: config.internalSecret,
        ttlMs: config.ticketTtlMs,
        issuer: 'cloudbase',
        audience: 'wechat',
    }, {
        clientId: client._id,
        action: parsed.action,
        account: parsed.account,
        bodyDigest: digestPrefix(sha256Hex(request.rawBody)),
        clientIp: scope.clientIp,
    })

    let response: Response
    let envelope: UpstreamEnvelope
    try {
        response = await fetch(`${config.wechatGatewayOrigin}/wechat/v1/invoke`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                [TICKET_HEADER]: ticket.token,
                [CLIENT_IP_HEADER]: scope.clientIp ?? '',
                ...(request.headers['x-wx-action'] === undefined
                    ? {}
                    : { 'X-Wx-Action': request.headers['x-wx-action'] }),
            },
            body: request.rawBody,
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        })
        const raw: unknown = await response.json()
        const parsed = readUpstreamEnvelope(raw)
        if (parsed === null) {
            throw new GovernanceError({ code: 'UPSTREAM_UNAVAILABLE', message: '上游响应结构异常，请稍后重试' })
        }
        envelope = parsed
    } catch (error) {
        await writeBack({
            governance, quota, scopes, tier,
            idempotencyKey, recordId: claim.recordId, action: parsed.action,
            ok: false, data: null, errorCode: 'UPSTREAM_UNAVAILABLE',
            upstreamKind: 'network', upstreamErrcode: null,
        })
        if (error instanceof GovernanceError) {
            throw error
        }
        throw new GovernanceError({
            code: 'UPSTREAM_UNAVAILABLE',
            message: '上游服务暂时不可用，请稍后重试',
            retryable: true,
        })
    }

    await writeBack({
        governance, quota, scopes, tier,
        idempotencyKey, recordId: claim.recordId, action: parsed.action,
        ok: envelope.ok,
        data: envelope.data,
        errorCode: envelope.error?.code ?? null,
        upstreamKind: envelope.meta.upstreamKind,
        upstreamErrcode: envelope.meta.upstreamErrcode ?? null,
    })
    return toDispatch(scope, response.status, envelope)
}
