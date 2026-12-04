/**
 * 基础消息路由：客服消息、输入状态、群发、模板消息与客服记录查询。
 * 复用约定：固定能力走 createCapabilityRoute；群发按 openids 是否存在动态选择 send/sendAll。
 * 关键约束：群发与模板消息依赖公众号权限，未开通时上游返回 48001，按权限类错误归一；
 * 查询类接口的参数走查询串，写操作走 JSON 体。
 */
import { createCapabilityRoute, createProxyGuards, readBody, type WechatRoute } from './shared'
import type { DispatchResult } from '../../../packages/runtime/src/middleware'
import type { WechatPayload } from '../lib/response'
import { requireActiveAccount } from '../lib/account.service'
import { invokeCapability } from '../lib/gateway'

/** 基础消息路由 */
export const messageRoutes: readonly WechatRoute[] = [
    createCapabilityRoute({ method: 'POST', path: '/api/:account/messages/custom', capability: 'message.custom.send', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/messages/typing', capability: 'message.custom.typing', guards: createProxyGuards() }),
    {
        method: 'POST',
        path: '/api/:account/messages/mass',
        guards: createProxyGuards(),
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const body = readBody(ctx.request)
            const openids = body['openids']
            const capability = Array.isArray(openids) && openids.length > 0 ? 'message.mass.send' : 'message.mass.sendAll'
            const account = await requireActiveAccount(ctx.scope.account ?? '')
            ctx.scope.capability = capability
            ctx.scope.action = `wechat/${capability}`
            return invokeCapability(ctx.scope, { account, capability, params: body, rawRequested: false })
        },
    },
    createCapabilityRoute({ method: 'POST', path: '/api/:account/messages/mass/preview', capability: 'message.mass.preview', guards: createProxyGuards() }),
    createCapabilityRoute({
        method: 'GET',
        path: '/api/:account/messages/mass/:msgId',
        capability: 'message.mass.get',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'msgId', field: 'msg_id' }],
    }),
    createCapabilityRoute({
        method: 'DELETE',
        path: '/api/:account/messages/mass/:msgId',
        capability: 'message.mass.delete',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'msgId', field: 'msg_id' }],
    }),
    createCapabilityRoute({ method: 'GET', path: '/api/:account/messages/custom/records', capability: 'message.custom.records', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/messages/template', capability: 'message.template.send', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'GET', path: '/api/:account/messages/templates', capability: 'message.template.list', guards: createProxyGuards(), paramSource: 'none' }),
    createCapabilityRoute({
        method: 'DELETE',
        path: '/api/:account/messages/templates/:templateId',
        capability: 'message.template.delete',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'templateId', field: 'template_id' }],
    }),
]
