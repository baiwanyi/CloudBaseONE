/**
 * 业务单入口编排：动作解析 → 鉴权 → 幂等键 → 令牌桶 → 熔断 → 配额 → 占位 → 转发 → 写回。
 * 复用约定：会话校验走 sessionGuard，准入状态机走 admission，熔断走 circuit，转发走 forward；
 * 响应一律经 requestScope 的 okResult / failResult 构造，异常统一由 toProxyError 归一。
 * 关键约束：X-Wx-Action 仅作日志标记，不参与路由与授权；非幂等写动作缺幂等键直接 400；
 * 转发失败才回滚配额与幂等占位，成功或重放不回滚；降级态跳过配额自增并拒绝非幂等写动作。
 */
import { isKnownAction, resolveAction } from './actionRegistry'
import {
    claimIdempotency,
    completeIdempotency,
    consumeQuota,
    failIdempotency,
    normalizeIdempotencyKey,
    releaseQuota,
    resolveQuotaTier,
    takeRateToken,
} from './admission'
import { assertCircuitClosed, recordCircuitFailure, recordCircuitSuccess } from './circuit'
import { ACCOUNT_PATTERN } from './constants'
import { ProxyError, authForbidden, badRequest, internalError, toProxyError } from './errors'
import { forwardRequest } from './forward'
import { logAlert } from './logger'
import { MSG } from './messageTexts'
import { getAccount } from './repository'
import { failResult, okResult, type RequestScope } from './requestScope'
import { verifySession } from './sessionGuard'
import type { ProxyRequest, ProxyResponse, ProxyResponseMeta } from '../types'
import { parseJsonObject, type DispatchResult } from '../../../packages/runtime/src/middleware'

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

/** 执行一次业务调用：鉴权 → 幂等键 → 令牌桶 → 熔断 → 配额 → 占位 → 转发 → 写回 */
export async function runInvokePipeline(
    headers: Record<string, string>,
    rawBody: string,
    scope: RequestScope,
): Promise<DispatchResult<ProxyResponse>> {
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
