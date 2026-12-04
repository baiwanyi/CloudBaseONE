/**
 * 路由公共构造：能力路由工厂与代理面守卫组合。
 * 复用约定：请求字段读取见 ./fields，上传与参数收集见 ./upload；原字段工具在本文件 re-export 保持兼容。
 * 关键约束：handler 只做账号解析、作用域标注与网关调用，不直接访问存储或上游。
 */
import { collectParams } from './upload'
import type { RouteContext, RouteDefinition } from '../../../packages/runtime/src/core'
import type { DispatchResult, HttpGuard } from '../../../packages/runtime/src/middleware'
import type { CapabilityName } from '../../../packages/wechat-mp/src'
import type { WechatPayload } from '../lib/response'
import { requireActiveAccount } from '../lib/account.service'
import { invokeCapability } from '../lib/gateway'
import {
    createAccountGuard,
    createAdminGuard,
    createAdminRateGuard,
    createCidrGuard,
    createJsonGuard,
    type WechatScope,
} from '../middleware'

export {
    readBooleanField,
    readBody,
    readNumberField,
    readObjectField,
    readPagination,
    readStringField,
    requireStringField,
} from './fields'

/** 本函数统一的路由定义 */
export type WechatRoute = RouteDefinition<WechatScope, WechatPayload>

/** 路径参数映射：字符串表示同名，对象表示路径段名与微信字段名不同 */
export type PathParamSpec = string | { readonly param: string; readonly field: string }

/** 能力路由选项 */
export interface CapabilityRouteOptions {
    readonly method: string
    readonly path: string
    readonly capability: CapabilityName
    readonly guards?: readonly HttpGuard<WechatScope>[]
    /** 参数来源：默认写操作取 body、读操作取 query */
    readonly paramSource?: 'body' | 'query' | 'none'
    /** 从路径段补充的参数名 */
    readonly pathParams?: readonly PathParamSpec[]
    /** 是否为文件上传能力 */
    readonly acceptsUpload?: boolean
}

/** 代理面守卫：来源白名单 → JSON → 管理密钥 → 限流 → 账号解析 */
export function createProxyGuards(): readonly HttpGuard<WechatScope>[] {
    return [
        createCidrGuard('admin'),
        createJsonGuard(),
        createAdminGuard(),
        createAdminRateGuard(),
        createAccountGuard({ requireActive: true, authMode: 'admin' }),
    ]
}

/** 构造能力路由：解析账号 → 解析参数 → 调用网关 */
export function createCapabilityRoute(options: CapabilityRouteOptions): WechatRoute {
    return {
        method: options.method,
        path: options.path,
        guards: options.guards ?? [],
        handler: async (ctx: RouteContext<WechatScope>): Promise<DispatchResult<WechatPayload>> => {
            const account = await requireActiveAccount(ctx.scope.account ?? '')
            ctx.scope.capability = options.capability
            ctx.scope.action = `wechat/${options.capability}`
            const { params, upload } = collectParams(ctx, options)
            return invokeCapability(ctx.scope, {
                account,
                capability: options.capability,
                params,
                ...(upload === undefined ? {} : { upload }),
                rawRequested: ctx.request.query['raw'] === '1',
            })
        },
    }
}
