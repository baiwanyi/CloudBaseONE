/**
 * 事件查询路由：按账号、消息类型与事件类型分页读取回调落库记录。
 * 复用约定：存储委托 store，分页参数经 shared 归一，响应由 lib/response 构造。
 * 关键约束：只读；条件为空时按时间倒序返回全部账号的最近事件；
 * 不回显原始 XML，只返回解析后的白名单字段。
 */
import { readPagination, type WechatRoute } from './shared'
import type { DispatchResult, HttpGuard } from '../../../packages/runtime/src/middleware'
import { WECHAT_COLLECTIONS } from '../lib/constants'
import { okResult, type WechatPayload } from '../lib/response'
import { getStore } from '../lib/store'
import { createAdminGuard, createAdminRateGuard, createCidrGuard, type WechatScope } from '../middleware'

/** 管理面守卫：只读端点不要求 JSON 内容类型 */
const adminGuards: readonly HttpGuard<WechatScope>[] = [
    createCidrGuard('admin'),
    createAdminGuard(),
    createAdminRateGuard(),
]

/** 事件列表投影：只返回排障需要的字段 */
const EVENT_FIELDS = ['account', 'msgType', 'event', 'eventKey', 'fromUser', 'content', 'createTime', 'receivedAt'] as const

/** 事件查询路由 */
export const adminEventRoutes: readonly WechatRoute[] = [
    {
        method: 'GET',
        path: '/admin/events',
        guards: adminGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const query = ctx.request.query
            const condition: Record<string, unknown> = {}
            if (query['account'] !== undefined) condition['account'] = query['account']
            if (query['msgType'] !== undefined) condition['msgType'] = query['msgType']
            if (query['event'] !== undefined) condition['event'] = query['event']
            const { limit, skip } = readPagination(query)
            const store = getStore()
            const items = await store.queryDocs(WECHAT_COLLECTIONS.events, condition, {
                orderByField: 'receivedAt',
                orderDirection: 'desc',
                skip,
                limit,
            })
            const total = await store.countDocs(WECHAT_COLLECTIONS.events, condition)
            return okResult(ctx.scope, {
                items: items.map((doc) => Object.fromEntries(EVENT_FIELDS.map((field) => [field, doc[field] ?? null]))),
                total,
                limit,
                skip,
            }, 'wechat/admin/events.list')
        },
    },
]
