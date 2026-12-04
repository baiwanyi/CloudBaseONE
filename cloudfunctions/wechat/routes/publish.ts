/**
 * 发布能力路由：草稿箱增删改查与发布、查询、删除、批量读取已发布文章。
 * 复用约定：全部走 createCapabilityRoute；微信多数接口是 POST + JSON 体，路径参数在此映射为微信字段名。
 * 关键约束：草稿总数与列表区分静态路径与动态段；发布与删除依赖认证服务号权限。
 */
import { createCapabilityRoute, createProxyGuards, type WechatRoute } from './shared'

/** 发布能力路由 */
export const publishRoutes: readonly WechatRoute[] = [
    createCapabilityRoute({ method: 'POST', path: '/api/:account/drafts', capability: 'draft.add', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'GET', path: '/api/:account/drafts', capability: 'draft.batchGet', guards: createProxyGuards(), paramSource: 'query' }),
    createCapabilityRoute({ method: 'GET', path: '/api/:account/drafts/count', capability: 'draft.count', guards: createProxyGuards(), paramSource: 'none' }),
    createCapabilityRoute({
        method: 'GET',
        path: '/api/:account/drafts/:mediaId',
        capability: 'draft.get',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'mediaId', field: 'media_id' }],
    }),
    createCapabilityRoute({
        method: 'PATCH',
        path: '/api/:account/drafts/:mediaId',
        capability: 'draft.update',
        guards: createProxyGuards(),
        pathParams: [{ param: 'mediaId', field: 'media_id' }],
    }),
    createCapabilityRoute({
        method: 'DELETE',
        path: '/api/:account/drafts/:mediaId',
        capability: 'draft.delete',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'mediaId', field: 'media_id' }],
    }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/publish', capability: 'publish.submit', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'GET', path: '/api/:account/publish', capability: 'publish.batchGet', guards: createProxyGuards(), paramSource: 'query' }),
    createCapabilityRoute({
        method: 'GET',
        path: '/api/:account/publish/articles/:articleId',
        capability: 'publish.article',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'articleId', field: 'article_id' }],
    }),
    createCapabilityRoute({
        method: 'GET',
        path: '/api/:account/publish/:publishId',
        capability: 'publish.get',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'publishId', field: 'publish_id' }],
    }),
    // 与 GET /publish/:publishId 同形态但参数名不同会触发路由注册冲突，删除走 articles 子路径
    createCapabilityRoute({
        method: 'DELETE',
        path: '/api/:account/publish/articles/:articleId',
        capability: 'publish.delete',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'articleId', field: 'article_id' }],
    }),
]
