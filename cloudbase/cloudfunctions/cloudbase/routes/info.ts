/**
 * 云开发信息路由：对外提供 GET /cloudbase/info，返回环境、套餐与资源点用量。
 * 复用约定：HTTP 编排与 Bearer 解析由 middleware 承担；作用域、包络与错误归一复用 lib/response；
 * 会话校验来自共享 device-auth 域，业务数据来自 lib/usage.service.ts。
 * 关键约束：未通过设备会话校验不得读取用量；响应只含白名单 DTO，不回显令牌、密钥、环境原始响应或堆栈。
 */
import type { CloudFunctionRequest, DispatchResult, ScopeSeed } from '../../../middleware'
import { createHttpFunction, createRequestId, extractBearerToken } from '../../../middleware'
import { createEnvelopeNormalizer, type NormalizedFailure } from '../../../shared/error-normalizer'
import { createConsoleRequestLogger } from '../../../shared/request-log'
import { getConfig } from '../lib/config'
import { verifyCloudbaseInfoSession } from '../lib/deviceAuth'
import { createRouteScope, failResult, normalizeRouteError, okResult, type RoutePayload, type RouteScope } from '../lib/response'
import { CloudbaseInfoService, type CloudbaseInfoData } from '../lib/usage.service'

/** 对外动作名 */
const ACTION = 'cloudbase/info'

/** 作用域与响应包络 */
type CloudbaseInfoScope = RouteScope
type CloudbaseInfoPayload = RoutePayload<CloudbaseInfoData>

/** 请求日志 */
const logRequest = createConsoleRequestLogger('cloudbase-info')

/** 构造作用域 */
const createScope = (seed: ScopeSeed): CloudbaseInfoScope => createRouteScope(seed, ACTION)

/**
 * 分发请求：只接受 GET /cloudbase/info（兼容网关根路径），先校验 Bearer 会话再查询用量。
 */
async function dispatch(
    request: CloudFunctionRequest,
    scope: CloudbaseInfoScope,
): Promise<DispatchResult<CloudbaseInfoPayload>> {
    const isInfoPath = request.path === '/cloudbase/info' || request.path === '/'
    if (!isInfoPath) {
        return failResult<CloudbaseInfoData>(scope, ACTION, 404, 'NOT_FOUND', '路径不存在')
    }
    if (request.method !== 'GET') {
        return failResult<CloudbaseInfoData>(scope, ACTION, 405, 'METHOD_NOT_ALLOWED', '该路径只接受 GET')
    }
    const token = extractBearerToken(request.headers['authorization'] ?? '')
    if (token === null) {
        return failResult<CloudbaseInfoData>(scope, ACTION, 401, 'AUTH_INVALID', '缺少或错误的会话凭据')
    }
    const config = getConfig()
    const auth = await verifyCloudbaseInfoSession(config, token)
    scope.clientId = auth.client._id
    const secretId = request.headers['x-zhai-tc-secret-id']
    const secretKey = request.headers['x-zhai-tc-secret-key']
    const secretToken = request.headers['x-zhai-tc-token']
    const managementConfig = {
        ...config,
        ...(typeof secretId === 'string' && secretId.length > 0 ? { secretId } : {}),
        ...(typeof secretKey === 'string' && secretKey.length > 0 ? { secretKey } : {}),
        ...(typeof secretToken === 'string' && secretToken.length > 0 ? { secretToken } : {}),
    }
    const isForce = request.query['force'] === '1'
    const data = await new CloudbaseInfoService(managementConfig).getInfo({ force: isForce })
    return okResult<CloudbaseInfoData>(scope, ACTION, data)
}

/** 错误归一：鉴权与输入错误保留状态码，其余以统一文案归为 500 */
const normalizeError = createEnvelopeNormalizer<CloudbaseInfoPayload, CloudbaseInfoScope>({
    mapError: (error, scope): NormalizedFailure<CloudbaseInfoPayload> =>
        normalizeRouteError<CloudbaseInfoData>(error, scope, ACTION, '云开发信息查询失败'),
    fallback: (error, scope): NormalizedFailure<CloudbaseInfoPayload> =>
        failResult<CloudbaseInfoData>(scope, ACTION, 500, 'INTERNAL_ERROR', '云开发信息查询失败'),
})

/** 云开发信息 HTTP 入口：由统一入口按路径分发 */
export const infoHandler = createHttpFunction<CloudbaseInfoScope, CloudbaseInfoPayload>({
    createScope,
    createRequestId,
    dispatch,
    normalizeError,
    onCompleted: ({ scope, result }): void => {
        logRequest({
            requestId: scope.requestId,
            status: result.status,
            ok: result.payload.ok,
            durationMs: Date.now() - scope.startedAt,
            errorCode: result.payload.error?.code ?? null,
        })
    },
})
