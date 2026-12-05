/**
 * 设备会话代理路由：公众号端三类请求统一落在 wechat 函数，由设备会话授权后直接调用本函数的账号与能力服务。
 * 复用约定：守卫用 middleware/deviceAuth 的会话校验，账号写入用 lib/account.service，业务调用用 lib/gateway；
 * 响应统一走 lib/response 的六字段包络，与既有管理面/代理面保持一致。
 * 关键约束：AppSecret 只在请求体中出现一次，保存后立即加密落库，响应只回掩码与鉴权状态；
 * 业务调用的能力名只接受白名单映射，禁止透传 URL、令牌或任意参数键；幂等键只做审计标记，不跨请求缓存结果。
 */
import { readBody, readObjectField, readStringField, type WechatRoute } from './shared'
import type { DispatchResult, HttpGuard } from '../../../packages/runtime/src/middleware'
import { getCapability, isCapabilityName, type CapabilityName } from '../../../packages/wechat-mp/src'
import { requireActiveAccount, resolveAccount, saveAccount, updateAccount } from '../lib/account.service'
import { invokeCapability } from '../lib/gateway'
import { okResult, type WechatPayload, WechatRequestError } from '../lib/response'
import { verifyAccountCredentials } from '../lib/token.service'
import { createJsonGuard, type WechatScope } from '../middleware'
import { createDeviceSessionGuard } from '../middleware/deviceAuth'

/** 代理面动作：沿用 cloudbase/* 授权，避免存量设备批量改授权 */
const CREDENTIALS_ACTION = 'cloudbase/wechat/credentials'
const SYNC_ACTION = 'cloudbase/wechat/accounts/sync'
const INVOKE_ACTION = 'cloudbase/wechat/invoke'

/** 设备会话代理守卫：JSON → 会话校验 */
function deviceGuards(action: string, isWrite: boolean): readonly HttpGuard<WechatScope>[] {
    return [createJsonGuard(), createDeviceSessionGuard(action, isWrite)]
}

/** 读取必填字符串，空串按缺字段处理 */
function requireText(body: Record<string, unknown>, key: string, message: string): string {
    const value = readStringField(body, key)
    if (value === undefined || value.length === 0) {
        throw new WechatRequestError(400, 'INPUT_INVALID', message)
    }
    return value
}

/**
 * 保存 AppID/AppSecret 并立即换取 access_token。
 * 关键约束：直接复用本函数账号服务，不再经 HTTP 自调管理面；明文密钥只在本次请求中流转。
 */
async function handleCredentials(ctx: Parameters<WechatRoute['handler']>[0]): Promise<DispatchResult<WechatPayload>> {
    const body = readBody(ctx.request)
    const alias = requireText(body, 'alias', 'alias 必填')
    const appid = requireText(body, 'appid', 'appid 必填')
    const appSecret = requireText(body, 'appSecret', 'appSecret 必填')
    if (appSecret.length < 16 || appSecret.length > 64) {
        throw new WechatRequestError(400, 'INPUT_INVALID', 'appSecret 须为 16~64 位字符串')
    }
    const safe = await saveAccount({ alias, appid, appSecret })
    const account = await resolveAccount(alias)
    if (account === null) {
        throw new WechatRequestError(500, 'INTERNAL_ERROR', '账号保存后未能读取')
    }
    await verifyAccountCredentials(account)
    return okResult(ctx.scope, { verified: true, appSecretMask: safe.appSecretMask }, CREDENTIALS_ACTION)
}

/** 同步账号展示信息：只更新平台允许回写的字段，不触碰密钥与令牌 */
async function handleAccountSync(ctx: Parameters<WechatRoute['handler']>[0]): Promise<DispatchResult<WechatPayload>> {
    const body = readBody(ctx.request)
    const alias = requireText(body, 'alias', 'alias 必填')
    const displayName = readStringField(body, 'displayName')
    const remark = readStringField(body, 'remark')
    const accountType = readStringField(body, 'accountType')
    const status = readStringField(body, 'status')
    const isVerified = readStringField(body, 'verified') === 'true'
    const patch = {
        ...(displayName === undefined ? {} : { appName: displayName }),
        ...(remark === undefined ? {} : { remark }),
        ...(status === 'active' || status === 'disabled' ? { status } : {}),
    }
    await updateAccount(alias, patch)
    return okResult(ctx.scope, {
        actionScope: ['admin', 'api', 'callback'],
        accountType: accountType ?? 'service',
        verified: isVerified,
    }, SYNC_ACTION)
}

/**
 * 统一业务调用：把平台动作名映射为 wechat-mp 能力名，参数只从 query 与 body 白名单字段构造。
 * 关键约束：file 字段只接受 base64 与媒体类型信息，上传走 wechat-mp 的 upload 契约；幂等头只记录到作用域，不缓存结果。
 */
async function handleInvoke(ctx: Parameters<WechatRoute['handler']>[0]): Promise<DispatchResult<WechatPayload>> {
    const body = readBody(ctx.request)
    const accountAlias = requireText(body, 'account', 'account 必填')
    const action = requireText(body, 'action', 'action 必填')
    const capability = readActionCapability(action)
    if (capability === null) {
        throw new WechatRequestError(400, 'ACTION_UNKNOWN', `未登记的动作：${action}`)
    }
    const account = await requireActiveAccount(accountAlias)
    if (account === null) {
        throw new WechatRequestError(404, 'ACCOUNT_NOT_FOUND', '账号不存在或已停用')
    }
    const query = readObjectField(body, 'query') ?? {}
    const requestBody = readObjectField(body, 'body') ?? {}
    const spec = getCapability(capability)
    if (spec === null || spec.credential === true) {
        throw new WechatRequestError(403, 'CAPABILITY_FORBIDDEN', '该能力不允许经由代理面调用')
    }
    ctx.scope.capability = capability
    ctx.scope.action = `wechat/${capability}`
    return invokeCapability(ctx.scope, {
        account,
        capability,
        params: spec.body === 'query' ? query : spec.body === 'none' ? {} : requestBody,
        rawRequested: false,
    })
}

/** 平台动作 → wechat-mp 能力名：只映射已登记白名单，未知动作返回 null */
function readActionCapability(action: string): CapabilityName | null {
    const mapping: Readonly<Record<string, string>> = {
        'menu.get': 'menu.get',
        'menu.create': 'menu.create',
        'menu.delete': 'menu.delete',
        'user.get': 'user.list',
        'user.info.batchget': 'user.infoBatch',
        'user.info.updateremark': 'user.remark',
        'tag.list': 'tag.list',
        'tag.create': 'tag.create',
        'tag.update': 'tag.update',
        'tag.delete': 'tag.delete',
        'tag.members.tag': 'tag.batchTag',
        'tag.members.untag': 'tag.batchUnTag',
        'tag.members.blacklist': 'blacklist.add',
        'tag.members.unblacklist': 'blacklist.remove',
        'tag.members.getblacklist': 'blacklist.list',
        'datacube.getusersummary': 'datacube.users.summary',
        'datacube.getusercumulate': 'datacube.users.cumulate',
        'datacube.getarticlesummary': 'datacube.articles.summary',
        'datacube.getarticletotal': 'datacube.articles.total',
        'datacube.getuserread': 'datacube.read',
        'datacube.getuserreadhour': 'datacube.read.hour',
        'datacube.getusershare': 'datacube.share',
        'datacube.getusersharehour': 'datacube.share.hour',
        'datacube.getupstreammsg': 'datacube.upstream.msg',
        'datacube.getupstreammsghour': 'datacube.upstream.msgHour',
        'datacube.getupstreammsgweek': 'datacube.upstream.msgWeek',
        'datacube.getupstreammsgmonth': 'datacube.upstream.msgMonth',
        'datacube.getupstreammsgdist': 'datacube.upstream.dist',
        'datacube.getupstreammsgdistweek': 'datacube.upstream.distWeek',
        'datacube.getupstreammsgdistmonth': 'datacube.upstream.distMonth',
        'datacube.getinterfacesummary': 'datacube.interfaces',
        'datacube.getinterfacesummaryhour': 'datacube.interfaces.hour',
        'draft.add': 'draft.add',
        'draft.update': 'draft.update',
        'draft.batchget': 'draft.batchGet',
        'freepublish.submit': 'publish.submit',
        'freepublish.get': 'publish.get',
        'material.add_material': 'material.add',
        'material.del_material': 'material.delete',
        'material.get_material': 'material.get',
        'qrcode.create': 'qrcode.create',
        'showqrcode': 'qrcode.show',
    }
    const mapped = mapping[action]
    return mapped === undefined || !isCapabilityName(mapped) ? null : mapped
}

/** 设备会话代理路由集合 */
export const proxyDeviceRoutes: readonly WechatRoute[] = [
    {
        method: '*',
        path: '/proxy/accounts/credentials',
        guards: deviceGuards(CREDENTIALS_ACTION, true),
        handler: handleCredentials,
    },
    {
        method: '*',
        path: '/proxy/accounts/sync',
        guards: deviceGuards(SYNC_ACTION, true),
        handler: handleAccountSync,
    },
    {
        method: '*',
        path: '/proxy/invoke',
        guards: deviceGuards(INVOKE_ACTION, true),
        handler: handleInvoke,
    },
]
