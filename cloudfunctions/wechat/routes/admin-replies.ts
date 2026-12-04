/**
 * 关键字回复管理路由：规则列表、新增、启停与删除。
 * 复用约定：业务委托 reply.service；守卫与响应构造来自 middleware 与 lib/response。
 * 关键约束：规则按账号隔离，跨账号不可见；删除与启停必须校验规则归属。
 */
import { readBody, readBooleanField, readNumberField, readObjectField, readStringField, requireStringField, type WechatRoute } from './shared'
import type { DispatchResult, HttpGuard } from '../../../packages/runtime/src/middleware'
import { MESSAGES } from '../lib/messages'
import { listRules, removeRule, saveRule, updateRule } from '../lib/reply.service'
import { okResult, type WechatPayload, WechatRequestError } from '../lib/response'
import { createAdminGuard, createAdminRateGuard, createCidrGuard, createJsonGuard, type WechatScope } from '../middleware'

/** 管理面守卫 */
const adminGuards: readonly HttpGuard<WechatScope>[] = [
    createCidrGuard('admin'),
    createJsonGuard(),
    createAdminGuard(),
    createAdminRateGuard(),
]

/** 从路径取规则标识 */
function ruleIdOf(params: Readonly<Record<string, string>>): string {
    const id = params['id']
    if (id === undefined || id.length === 0) {
        throw new WechatRequestError(404, 'REPLY_NOT_FOUND', '关键字规则不存在')
    }
    return id
}

/** 关键字回复管理路由 */
export const adminReplyRoutes: readonly WechatRoute[] = [
    {
        method: 'GET',
        path: '/admin/replies',
        guards: adminGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => okResult(ctx.scope, {
            rules: await listRules(ctx.request.query['account']),
        }, 'wechat/admin/replies.list'),
    },
    {
        method: 'POST',
        path: '/admin/replies',
        guards: adminGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const body = readBody(ctx.request)
            const account = requireStringField(body, 'account')
            const payload = readObjectField(body, 'payload')
            if (payload === undefined) throw new WechatRequestError(400, 'REPLY_INVALID', MESSAGES.replyRuleInvalid)
            const rule = await saveRule(account, {
                matchType: requireStringField(body, 'matchType'),
                keyword: requireStringField(body, 'keyword'),
                replyType: requireStringField(body, 'replyType'),
                payload,
                ...(readNumberField(body, 'priority') === undefined ? {} : { priority: readNumberField(body, 'priority') }),
                ...(readBooleanField(body, 'enabled') === undefined ? {} : { enabled: readBooleanField(body, 'enabled') }),
            })
            return okResult(ctx.scope, { rule }, 'wechat/admin/replies.save')
        },
    },
    {
        method: 'PATCH',
        path: '/admin/replies/:id',
        guards: adminGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const body = readBody(ctx.request)
            const account = requireStringField(body, 'account')
            const rule = await updateRule(account, ruleIdOf(ctx.params), {
                ...(readNumberField(body, 'priority') === undefined ? {} : { priority: readNumberField(body, 'priority') }),
                ...(readBooleanField(body, 'enabled') === undefined ? {} : { enabled: readBooleanField(body, 'enabled') }),
            })
            return okResult(ctx.scope, { rule }, 'wechat/admin/replies.update')
        },
    },
    {
        method: 'DELETE',
        path: '/admin/replies/:id',
        guards: adminGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const account = readStringField(ctx.request.query, 'account')
            if (account === undefined) throw new WechatRequestError(400, 'PARAMS_INVALID', '缺少 account 查询参数')
            const isDeleted = await removeRule(account, ruleIdOf(ctx.params))
            if (!isDeleted) throw new WechatRequestError(404, 'REPLY_NOT_FOUND', '关键字规则不存在')
            return okResult(ctx.scope, { deleted: true }, 'wechat/admin/replies.remove')
        },
    },
]
