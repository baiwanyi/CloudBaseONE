/**
 * 审计查询路由：按账号分页读取管理面与代理面的调用记录。
 * 复用约定：查询委托 audit.service，分页参数经 shared 归一。
 * 关键约束：只读；返回字段固定，不含请求体、令牌与完整密钥。
 */
import { readPagination, type WechatRoute } from './shared'
import type { DispatchResult, HttpGuard } from '../../../packages/runtime/src/middleware'
import { listAudit } from '../lib/audit.service'
import { okResult, type WechatPayload } from '../lib/response'
import { createAdminGuard, createAdminRateGuard, createCidrGuard, type WechatScope } from '../middleware'

/** 管理面守卫：只读端点不要求 JSON 内容类型 */
const adminGuards: readonly HttpGuard<WechatScope>[] = [
    createCidrGuard('admin'),
    createAdminGuard(),
    createAdminRateGuard(),
]

/** 审计查询路由 */
export const adminAuditRoutes: readonly WechatRoute[] = [
    {
        method: 'GET',
        path: '/admin/audit',
        guards: adminGuards,
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => {
            const { limit, skip } = readPagination(ctx.request.query)
            const page = await listAudit({
                ...(ctx.request.query['account'] === undefined ? {} : { account: ctx.request.query['account'] }),
                limit,
                skip,
            })
            return okResult(ctx.scope, { items: page.items, total: page.total, limit, skip }, 'wechat/admin/audit.list')
        },
    },
]
