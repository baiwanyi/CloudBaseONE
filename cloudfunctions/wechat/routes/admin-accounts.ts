/**
 * 账号管理路由：账号增删改查、凭据校验与主密钥轮换后的批量重加密。
 * 复用约定：业务委托 account.service 与 token.service；守卫与响应构造来自 middleware 与 lib/response。
 * 关键约束：所有写操作要求 JSON 内容类型并通过管理密钥；响应只含掩码字段；
 * 删除与重加密属高影响操作，需在审计日志中可见。
 */
import { readBody, readStringField, requireStringField, type WechatRoute } from './shared'
import type { DispatchResult, HttpGuard } from '../../../packages/runtime/src/middleware'
import { listAccounts, readAccount, reencryptAccounts, removeAccount, resolveAccount, saveAccount, updateAccount } from '../lib/account.service'
import { MESSAGES } from '../lib/messages'
import { okResult, type WechatPayload, WechatRequestError } from '../lib/response'
import { verifyAccountCredentials } from '../lib/token.service'
import { createAccountGuard, createAdminGuard, createAdminRateGuard, createCidrGuard, createJsonGuard, type WechatScope } from '../middleware'

/** 管理面守卫：来源白名单 → JSON → 管理密钥 → 限流 */
const adminGuards: readonly HttpGuard<WechatScope>[] = [
    createCidrGuard('admin'),
    createJsonGuard(),
    createAdminGuard(),
    createAdminRateGuard(),
]

/** 读取路径中的账号别名 */
function accountOf(params: Readonly<Record<string, string>>): string {
    const alias = params['account']
    if (alias === undefined || alias.length === 0) {
        throw new WechatRequestError(404, 'ACCOUNT_NOT_FOUND', MESSAGES.accountNotFound)
    }
    return alias
}

/** 账号管理路由 */
export const adminAccountRoutes: readonly WechatRoute[] = [
    {
        method: 'GET',
        path: '/admin/accounts',
        guards: adminGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => okResult(ctx.scope, {
            accounts: await listAccounts(),
        }, 'wechat/admin/accounts.list'),
    },
    {
        method: 'POST',
        path: '/admin/accounts',
        guards: adminGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const body = readBody(ctx.request)
            const appName = readStringField(body, 'appName')
            const type = readStringField(body, 'type')
            const token = readStringField(body, 'token')
            const encodingAesKey = readStringField(body, 'encodingAesKey')
            const msgMode = readStringField(body, 'msgMode')
            const remark = readStringField(body, 'remark')
            const status = readStringField(body, 'status')
            const account = await saveAccount({
                alias: requireStringField(body, 'alias'),
                appid: requireStringField(body, 'appid'),
                appSecret: requireStringField(body, 'appSecret'),
                ...(appName === undefined ? {} : { appName }),
                ...(type === undefined ? {} : { type }),
                ...(token === undefined ? {} : { token }),
                ...(encodingAesKey === undefined ? {} : { encodingAesKey }),
                ...(msgMode === undefined ? {} : { msgMode }),
                ...(remark === undefined ? {} : { remark }),
                ...(status === undefined ? {} : { status }),
            })
            return okResult(ctx.scope, { account }, 'wechat/admin/accounts.save')
        },
    },
    {
        method: 'POST',
        path: '/admin/accounts/reencrypt',
        guards: adminGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => okResult(
            ctx.scope,
            await reencryptAccounts(),
            'wechat/admin/accounts.reencrypt',
        ),
    },
    {
        method: 'GET',
        path: '/admin/accounts/:account',
        guards: adminGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const account = await readAccount(accountOf(ctx.params))
            if (account === null) throw new WechatRequestError(404, 'ACCOUNT_NOT_FOUND', MESSAGES.accountNotFound)
            return okResult(ctx.scope, { account }, 'wechat/admin/accounts.get')
        },
    },
    {
        method: 'PATCH',
        path: '/admin/accounts/:account',
        guards: adminGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const body = readBody(ctx.request)
            const appName = readStringField(body, 'appName')
            const remark = readStringField(body, 'remark')
            const msgMode = readStringField(body, 'msgMode')
            const status = readStringField(body, 'status')
            const account = await updateAccount(accountOf(ctx.params), {
                ...(appName === undefined ? {} : { appName }),
                ...(remark === undefined ? {} : { remark }),
                ...(msgMode === undefined ? {} : { msgMode }),
                ...(status === undefined ? {} : { status }),
            })
            return okResult(ctx.scope, { account }, 'wechat/admin/accounts.update')
        },
    },
    {
        method: 'DELETE',
        path: '/admin/accounts/:account',
        guards: adminGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const isDeleted = await removeAccount(accountOf(ctx.params))
            if (!isDeleted) throw new WechatRequestError(404, 'ACCOUNT_NOT_FOUND', MESSAGES.accountNotFound)
            return okResult(ctx.scope, { deleted: true }, 'wechat/admin/accounts.remove')
        },
    },
    {
        method: 'POST',
        path: '/admin/accounts/:account/verify',
        guards: [...adminGuards, createAccountGuard({ requireActive: false, authMode: 'admin' })],
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const account = await resolveAccount(accountOf(ctx.params))
            if (account === null) throw new WechatRequestError(404, 'ACCOUNT_NOT_FOUND', MESSAGES.accountNotFound)
            await verifyAccountCredentials(account)
            return okResult(ctx.scope, { verified: true, alias: account.alias }, 'wechat/admin/accounts.verify')
        },
    },
]
