/**
 * 自定义菜单路由：创建、查询、删除、个性化菜单与匹配测试。
 * 复用约定：全部走 createCapabilityRoute，参数来源与微信接口一致。
 * 关键约束：删除菜单无请求体；删除个性化菜单需要 menuid，必须从 body 读取。
 */
import { createCapabilityRoute, createProxyGuards, type WechatRoute } from './shared'

/** 自定义菜单路由 */
export const menuRoutes: readonly WechatRoute[] = [
    createCapabilityRoute({ method: 'POST', path: '/api/:account/menu', capability: 'menu.create', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'GET', path: '/api/:account/menu', capability: 'menu.get', guards: createProxyGuards(), paramSource: 'none' }),
    createCapabilityRoute({ method: 'DELETE', path: '/api/:account/menu', capability: 'menu.delete', guards: createProxyGuards(), paramSource: 'none' }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/menu/conditional', capability: 'menu.addConditional', guards: createProxyGuards() }),
    createCapabilityRoute({
        method: 'DELETE',
        path: '/api/:account/menu/conditional',
        capability: 'menu.delConditional',
        guards: createProxyGuards(),
        paramSource: 'body',
    }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/menu/match', capability: 'menu.tryMatch', guards: createProxyGuards() }),
    createCapabilityRoute({ method: 'GET', path: '/api/:account/menu/current', capability: 'menu.current', guards: createProxyGuards(), paramSource: 'none' }),
]
