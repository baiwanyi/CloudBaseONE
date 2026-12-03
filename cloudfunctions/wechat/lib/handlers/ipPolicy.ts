/**
 * IP 名单端点：owner 读取或变更白名单与黑名单。
 * 复用约定：名单读写复用 lib/ipPolicy，会话与 owner 角色校验走 sessionGuard，
 * 响应由 requestScope 统一构造；错误文案集中在 messageTexts。
 * 关键约束：明文 IP 只在入口出现，落库前由名单模块哈希；封禁时长只接受正数有限数；
 * 审计日志只记操作结果与备注，不记任何凭据。
 */
import type { ProxyResponse } from '../../types'
import type { RequestScope } from '../requestScope'
import {
    assertMethodAllowed,
    parseJsonObject,
    parseLimitParam,
    parsePositiveIntParam,
    type DispatchResult,
} from '../../../../packages/runtime/src/middleware'
import { allowedMethodsFor } from '../../api'
import { ENDPOINTS } from '../endpoints'
import { ProxyError, badRequest } from '../errors'
import { addNameEntry, listNameEntries } from '../ipPolicy'
import { logEvent } from '../logger'
import { MSG } from '../messageTexts'
import { okResult } from '../requestScope'
import { assertOwner, verifySession } from '../sessionGuard'

/** 处理 IP 名单读取与变更 */
export async function handleIps(
    method: string,
    query: Record<string, string>,
    rawBody: string,
    scope: RequestScope,
    headers: Record<string, string>,
): Promise<DispatchResult<ProxyResponse>> {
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
    throw new ProxyError({ code: 'NOT_FOUND', message: MSG.common.pathNotFound })
}
