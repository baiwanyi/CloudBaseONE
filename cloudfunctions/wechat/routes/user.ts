/**
 * 用户管理路由：用户列表与详情、备注、标签、黑名单。
 * 复用约定：固定能力走 createCapabilityRoute；路径中的 openid、tagId 映射为微信字段名。
 * 关键约束：标签与黑名单接口多为 POST + JSON 体，读操作通过 paramSource=query 转成体参数；
 * 用户信息含昵称等个人信息，只透传不落库。
 */
import { createCapabilityRoute, createProxyGuards, type WechatRoute } from './shared'

/** 用户管理路由 */
export const userRoutes: readonly WechatRoute[] = [
    createCapabilityRoute({ method: 'GET', path: '/api/:account/users', capability: 'user.list', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/users/batch', capability: 'user.infoBatch', guards: createProxyGuards() }),
    createCapabilityRoute({
        method: 'GET',
        path: '/api/:account/users/:openid',
        capability: 'user.info',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'openid', field: 'openid' }],
    }),
    createCapabilityRoute({
        method: 'PUT',
        path: '/api/:account/users/:openid/remark',
        capability: 'user.remark',
        guards: createProxyGuards(),
        pathParams: [{ param: 'openid', field: 'openid' }],
    }),
    createCapabilityRoute({ method: 'GET', path: '/api/:account/tags', capability: 'tag.list', guards: createProxyGuards(), paramSource: 'none' }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/tags', capability: 'tag.create', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'PUT', path: '/api/:account/tags', capability: 'tag.update', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'DELETE', path: '/api/:account/tags', capability: 'tag.delete', guards: createProxyGuards(), paramSource: 'body' }),
    createCapabilityRoute({
        method: 'GET',
        path: '/api/:account/tags/:tagId/users',
        capability: 'tag.users',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'tagId', field: 'tagid' }],
    }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/tags/members', capability: 'tag.batchTag', guards: createProxyGuards() }),
    createCapabilityRoute({
        method: 'DELETE',
        path: '/api/:account/tags/members',
        capability: 'tag.batchUnTag',
        guards: createProxyGuards(),
        paramSource: 'body',
    }),
    createCapabilityRoute({
        method: 'GET',
        path: '/api/:account/users/:openid/tags',
        capability: 'tag.userTags',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'openid', field: 'openid' }],
    }),
    createCapabilityRoute({ method: 'GET', path: '/api/:account/blacklist', capability: 'blacklist.list', guards: createProxyGuards(), paramSource: 'query' }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/blacklist', capability: 'blacklist.add', guards: createProxyGuards() }),
    createCapabilityRoute({
        method: 'DELETE',
        path: '/api/:account/blacklist',
        capability: 'blacklist.remove',
        guards: createProxyGuards(),
        paramSource: 'body',
    }),
]
