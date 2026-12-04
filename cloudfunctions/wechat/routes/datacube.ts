/**
 * 数据统计路由：用户、图文、分享、消息与接口分析数据。
 * 复用约定：全部走 createCapabilityRoute，参数为 JSON 体的 beginDate / endDate。
 * 关键约束：统计接口返回的是聚合结果，不做二次加工；日期区间由微信侧限制（通常 7/30 天）。
 */
import { createCapabilityRoute, createProxyGuards, type WechatRoute } from './shared'

/** 数据统计路由 */
export const datacubeRoutes: readonly WechatRoute[] = [
    createCapabilityRoute({ method: 'POST', path: '/api/:account/datacube/users', capability: 'datacube.users.summary', guards: createProxyGuards() }),
    createCapabilityRoute({
        method: 'POST',
        path: '/api/:account/datacube/users/cumulate',
        capability: 'datacube.users.cumulate',
        guards: createProxyGuards(),
    }),
    createCapabilityRoute({
        method: 'POST',
        path: '/api/:account/datacube/articles',
        capability: 'datacube.articles.summary',
        guards: createProxyGuards(),
    }),
    createCapabilityRoute({
        method: 'POST',
        path: '/api/:account/datacube/articles/total',
        capability: 'datacube.articles.total',
        guards: createProxyGuards(),
    }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/datacube/read', capability: 'datacube.read', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/datacube/read/hour', capability: 'datacube.read.hour', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/datacube/share', capability: 'datacube.share', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/datacube/share/hour', capability: 'datacube.share.hour', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/datacube/messages', capability: 'datacube.upstream.msg', guards: createProxyGuards() }),
    createCapabilityRoute({
        method: 'POST',
        path: '/api/:account/datacube/messages/hour',
        capability: 'datacube.upstream.msgHour',
        guards: createProxyGuards(),
    }),
    createCapabilityRoute({
        method: 'POST',
        path: '/api/:account/datacube/messages/week',
        capability: 'datacube.upstream.msgWeek',
        guards: createProxyGuards(),
    }),
    createCapabilityRoute({
        method: 'POST',
        path: '/api/:account/datacube/messages/month',
        capability: 'datacube.upstream.msgMonth',
        guards: createProxyGuards(),
    }),
    createCapabilityRoute({
        method: 'POST',
        path: '/api/:account/datacube/messages/dist',
        capability: 'datacube.upstream.dist',
        guards: createProxyGuards(),
    }),
    createCapabilityRoute({
        method: 'POST',
        path: '/api/:account/datacube/messages/dist/week',
        capability: 'datacube.upstream.distWeek',
        guards: createProxyGuards(),
    }),
    createCapabilityRoute({
        method: 'POST',
        path: '/api/:account/datacube/messages/dist/month',
        capability: 'datacube.upstream.distMonth',
        guards: createProxyGuards(),
    }),
    createCapabilityRoute({
        method: 'POST',
        path: '/api/:account/datacube/interfaces',
        capability: 'datacube.interfaces',
        guards: createProxyGuards(),
    }),
    createCapabilityRoute({
        method: 'POST',
        path: '/api/:account/datacube/interfaces/hour',
        capability: 'datacube.interfaces.hour',
        guards: createProxyGuards(),
    }),
]
