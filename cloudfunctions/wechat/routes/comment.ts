/**
 * 留言（评论）管理路由：开关评论、查看评论、精选与取消精选、删除评论与回复。
 * 复用约定：全部走 createCapabilityRoute；查询评论是 POST + JSON 体。
 * 关键约束：删除评论与删除回复都要求 JSON 体；评论数据依赖已发布文章，未发布时返回业务错误。
 */
import { createCapabilityRoute, createProxyGuards, type WechatRoute } from './shared'

/** 留言（评论）管理路由 */
export const commentRoutes: readonly WechatRoute[] = [
    createCapabilityRoute({ method: 'POST', path: '/api/:account/comments/open', capability: 'comment.open', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/comments/close', capability: 'comment.close', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'GET', path: '/api/:account/comments', capability: 'comment.list', guards: createProxyGuards(), paramSource: 'query' }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/comments/mark', capability: 'comment.mark', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/comments/unmark', capability: 'comment.unmark', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/comments', capability: 'comment.delete', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/comments/reply', capability: 'comment.reply.add', guards: createProxyGuards() }),
    createCapabilityRoute({
        method: 'DELETE',
        path: '/api/:account/comments/reply',
        capability: 'comment.reply.delete',
        guards: createProxyGuards(),
        paramSource: 'body',
    }),
]
