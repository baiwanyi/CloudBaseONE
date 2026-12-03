/**
 * 账号同步端点：上报账号业务资料并回写平台授权的动作范围。
 * 复用约定：会话校验与 owner 之外的角色策略由 sessionGuard 承担，账号记录读写走 repository，
 * 响应统一由 requestScope 的 okResult 构造；文案字段只做类型与长度收窄，不做业务枚举校验。
 * 关键约束：只有平台已登记且启用的账号才允许同步；profile 只写业务元数据，
 * secretCipher 始终留在 cb_wechat_accounts，任何字段都不得回传密钥。
 */
import type { ProxyResponse } from '../../types'
import type { RequestScope } from '../requestScope'
import { assertMethodAllowed, parseJsonObject, type DispatchResult } from '../../../../packages/runtime/src/middleware'
import { allowedMethodsFor } from '../../api'
import { listActions } from '../actionRegistry'
import { ACCOUNT_PATTERN } from '../constants'
import { ENDPOINTS } from '../endpoints'
import { authForbidden, badRequest } from '../errors'
import { logEvent } from '../logger'
import { MSG } from '../messageTexts'
import { getAccount, upsertAccountProfile } from '../repository'
import { okResult } from '../requestScope'
import { verifySession } from '../sessionGuard'

/** 账号同步文案字段上限：与项目侧输入约束一致，超长即拒绝而不是静默截断 */
const ACCOUNT_SYNC_TEXT_LIMIT = 100
const ACCOUNT_SYNC_SHORT_LIMIT = 32

/**
 * 读取账号同步的文案字段：缺省与 null 一律归一为空串，非字符串或超长返回 null 由调用方拒绝。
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

/** 处理账号资料同步 */
export async function handleAccountsSync(
    method: string,
    rawBody: string,
    scope: RequestScope,
    headers: Record<string, string>,
): Promise<DispatchResult<ProxyResponse>> {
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
