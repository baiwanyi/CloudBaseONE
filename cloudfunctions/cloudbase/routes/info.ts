/**
 * 云开发信息处理：对外提供 GET /cloudbase/info，返回环境、套餐与资源点用量。
 * 复用约定：会话校验与准入守卫复用 middleware 的同一份实例，业务数据来自 lib/usage.service，
 * 响应由 lib/response 统一组装。
 * 关键约束：守卫顺序为来源准入 → 方法断言 → 会话校验；/info 与根路径共用本处理器，
 * 不把鉴权提到路由级守卫，避免两条路由的 405/401 判定顺序不一致；未通过会话校验不得读取用量；
 * 管理 API 临时凭据只经白名单请求头读取，不接受 query 传入，避免密钥随 URL 进入接入层日志；
 * 响应只含白名单 DTO，不回显令牌、密钥、环境原始响应或堆栈。
 */
import type { CloudbaseScope } from '../middleware'
import { type RouteContext } from '../../../packages/runtime/src/core'
import { assertMethodAllowed, type DispatchResult } from '../../../packages/runtime/src/middleware'
import { getConfig } from '../lib/config'
import { okResult, type RoutePayload } from '../lib/response'
import { CloudbaseInfoService, type CloudbaseInfoData } from '../lib/usage.service'
import { createAccessControlGuard, createInfoSessionGuard, requireSessionAuth } from '../middleware'

/** 对外动作名：日志、配额档位与包络统一使用斜杠形式 */
const ACTION = 'cloudbase/info'

/** 会话守卫实例：/info 与根路径共用同一份实例，避免两处校验口径漂移 */
const infoSessionGuard = createInfoSessionGuard(ACTION)
/** 来源准入守卫实例：无数据库读以外的状态，复用单例即可 */
const accessControlGuard = createAccessControlGuard()

/** 处理云开发信息查询：先判来源准入，再断言方法、校验会话，最后查询用量 */
export async function handleInfo(
    ctx: RouteContext<CloudbaseScope>,
): Promise<DispatchResult<RoutePayload<CloudbaseInfoData>>> {
    ctx.scope.action = ACTION
    await accessControlGuard(ctx.request, ctx.scope)
    assertMethodAllowed(ctx.request.method, ['GET'])
    await infoSessionGuard(ctx.request, ctx.scope)
    // 守卫已回填鉴权结果：此处读取一次，确保 handler 不会在守卫被误删时静默放行
    requireSessionAuth(ctx.scope)
    const config = getConfig()
    // 凭据只从白名单请求头读取：实测网关透传自定义头，不接受 query 传入，避免密钥被 URL 日志留存
    const secretId = ctx.request.headers['x-cloudbase-tc-secret-id']
    const secretKey = ctx.request.headers['x-cloudbase-tc-secret-key']
    const secretToken = ctx.request.headers['x-cloudbase-tc-token']
    const managementConfig = {
        ...config,
        ...(typeof secretId === 'string' && secretId.length > 0 ? { secretId } : {}),
        ...(typeof secretKey === 'string' && secretKey.length > 0 ? { secretKey } : {}),
        ...(typeof secretToken === 'string' && secretToken.length > 0 ? { secretToken } : {}),
    }
    const isForce = ctx.request.query['force'] === '1'
    const data = await new CloudbaseInfoService(managementConfig).getInfo({ force: isForce })
    return okResult<CloudbaseInfoData>(ctx.scope, ACTION, data)
}
