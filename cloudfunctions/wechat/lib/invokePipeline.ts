/**
 * 业务单入口编排：动作解析 → 内部票据验票 → 账号可用性 → 上游转发 → 错误分类回传。
 * 复用约定：身份与治理结论由 cloudbase 侧的内部票据携带，验票复用 ticketGuard；转发走 forward，
 * 响应一律经 requestScope 构造，异常统一由 toProxyError 归一；meta 携带上游错误分类供调用方写回。
 * 关键约束：X-Wx-Action 仅作日志标记，不参与路由与授权；本函数不再读写治理状态，
 * 幂等、配额与熔断全部由 cloudbase 侧负责，转发失败只回传分类结果，不做任何状态回滚。
 */
import { isKnownAction, resolveAction } from './actionRegistry'
import { ACCOUNT_PATTERN } from './constants'
import { ProxyError, authForbidden, badRequest, toProxyError } from './errors'
import { forwardRequest } from './forward'
import { logAlert } from './logger'
import { MSG } from './messageTexts'
import { getAccount } from './repository'
import { failResult, okResult, type RequestScope } from './requestScope'
import { verifyTicket } from './ticketGuard'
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

/** 执行一次业务调用：验票 → 动作登记 → 账号可用性 → 转发 → 分类回传 */
export async function runInvokePipeline(
    headers: Record<string, string>,
    rawBody: string,
    scope: RequestScope,
): Promise<DispatchResult<ProxyResponse>> {
    const body = parseJsonObject(rawBody)
    const request = parseProxyRequest(body, headers)
    scope.actionMismatch = headers['x-wx-action-mismatch'] === 'true'

    const ticket = verifyTicket(scope, headers, scope.bodyDigest)
    if (ticket.action !== request.action || ticket.account !== request.account) {
        throw badRequest('票据声明与请求正文不一致')
    }

    const actionRule = resolveAction(request.action)
    if (actionRule === null || !isKnownAction(request.action)) {
        // 未登记动作只记日志与计数，不升级为 IP 封禁
        await logAlert(scope.requestId, MSG.alert.unknownAction(request.action), {
            clientId: ticket.clientId,
            account: request.account,
            action: request.action,
            clientIp: scope.clientIp,
        })
        throw new ProxyError({ code: 'ACTION_UNKNOWN', message: MSG.common.actionUnknown })
    }

    const accountRead = await getAccount(request.account)
    if (accountRead.record === null) {
        throw badRequest(MSG.common.accountNotRegistered(request.account))
    }
    if (accountRead.record.status !== 'active') {
        throw authForbidden(MSG.common.accountDisabled(request.account))
    }

    try {
        const outcome = await forwardRequest(actionRule, request, accountRead.record)
        scope.attempts = outcome.attempts
        scope.tokenRefreshed = outcome.tokenRefreshed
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
        const meta: ProxyResponseMeta = {
            attempts: scope.attempts,
            durationMs: Date.now() - scope.startedAt,
            ...(scope.tokenRefreshed ? { tokenRefreshed: true } : {}),
            upstreamKind: proxyError.kind,
            upstreamErrcode: proxyError.errcode,
        }
        return failResult(scope.requestId, request.action, proxyError, meta)
    }
}
