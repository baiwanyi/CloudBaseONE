/**
 * 云开发信息路由：对外提供 GET /cloudbase/info，返回环境、套餐与资源点用量。
 * 复用约定：HTTP 编排、Bearer 解析、安全响应头、错误归一与日志统一由 middleware 承载；
 * 会话校验来自共享 device-auth 域，业务数据来自 lib/usage.service.ts。
 * 关键约束：未通过设备会话校验不得读取用量；响应只含白名单 DTO，不回显令牌、密钥、环境原始响应或堆栈。
 */
import type { ScopeSeed, CloudFunctionRequest, DispatchResult } from '../../../middleware'
import {
    createHttpFunction,
    createRequestId,
    extractBearerToken,
    HttpInputError,
} from '../../../middleware'
import { DeviceAuthError } from '../../../middleware/device'
import { type Envelope, failEnvelope, okEnvelope } from '../../../shared/envelope'
import { createEnvelopeNormalizer, type NormalizedFailure } from '../../../shared/error-normalizer'
import { createConsoleRequestLogger } from '../../../shared/request-log'
import { getConfig } from '../lib/config'
import { verifyCloudbaseInfoSession } from '../lib/deviceAuth'
import { CloudbaseInfoService, type CloudbaseInfoData } from '../lib/usage.service'

/** 作用域：只保存传输层必要字段 */
interface CloudbaseInfoScope {
    readonly requestId: string
    readonly startedAt: number
    readonly clientIp: string | null
    clientId: string | null
    readonly bodyBytes: number
    readonly bodyDigest: string
}

/** 响应包络 */
type CloudbaseInfoPayload = Envelope<CloudbaseInfoData | null, string>

/** 请求日志 */
const logRequest = createConsoleRequestLogger('cloudbase-info')

/** 构造作用域 */
function createScope(seed: ScopeSeed): CloudbaseInfoScope {
    return {
        requestId: seed.requestId,
        startedAt: seed.startedAt,
        clientIp: null,
        clientId: null,
        bodyBytes: 0,
        bodyDigest: '',
    }
}

/** 构造 meta */
function buildMeta(scope: CloudbaseInfoScope): { readonly attempts: number; readonly durationMs: number } {
    return { attempts: 0, durationMs: Date.now() - scope.startedAt }
}

/** 成功响应 */
function okResult(scope: CloudbaseInfoScope, data: CloudbaseInfoData): DispatchResult<CloudbaseInfoPayload> {
    return { status: 200, payload: okEnvelope<CloudbaseInfoData, string>(scope.requestId, data, buildMeta(scope), 'cloudbase/info') }
}

/**
 * 分发请求：只接受 GET /cloudbase/info（兼容网关根路径），先校验 Bearer 会话再查询用量。
 */
async function dispatch(
    request: CloudFunctionRequest,
    scope: CloudbaseInfoScope,
): Promise<DispatchResult<CloudbaseInfoPayload>> {
    const isInfoPath = request.path === '/cloudbase/info' || request.path === '/'
    if (!isInfoPath) {
        return {
            status: 404,
            payload: failEnvelope<CloudbaseInfoData, string>(scope.requestId, 'cloudbase/info', {
                code: 'NOT_FOUND',
                errcode: null,
                message: '路径不存在',
                retryable: false,
            }, buildMeta(scope)),
        }
    }
    if (request.method !== 'GET') {
        return {
            status: 405,
            payload: failEnvelope<CloudbaseInfoData, string>(scope.requestId, 'cloudbase/info', {
                code: 'METHOD_NOT_ALLOWED',
                errcode: null,
                message: '该路径只接受 GET',
                retryable: false,
            }, buildMeta(scope)),
        }
    }
    const token = extractBearerToken(request.headers['authorization'] ?? '')
    if (token === null) {
        return {
            status: 401,
            payload: failEnvelope<CloudbaseInfoData, string>(scope.requestId, 'cloudbase/info', {
                code: 'AUTH_INVALID',
                errcode: null,
                message: '缺少或错误的会话凭据',
                retryable: false,
            }, buildMeta(scope)),
        }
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
    const data = await new CloudbaseInfoService(managementConfig).getInfo()
    return okResult(scope, data)
}

/** 失败归一：鉴权错误保留状态码，其余统一 500 */
function fallbackFailure(error: unknown, scope: CloudbaseInfoScope): NormalizedFailure<CloudbaseInfoPayload> {
    if (error instanceof DeviceAuthError) {
        return {
            status: error.status,
            payload: failEnvelope<CloudbaseInfoData, string>(scope.requestId, 'cloudbase/info', {
                code: error.code,
                errcode: null,
                message: error.message,
                retryable: error.retryable,
                ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }),
            }, buildMeta(scope)),
        }
    }
    if (error instanceof HttpInputError) {
        return {
            status: error.status,
            payload: failEnvelope<CloudbaseInfoData, string>(scope.requestId, 'cloudbase/info', {
                code: error.status === 405 ? 'METHOD_NOT_ALLOWED' : 'BAD_REQUEST',
                errcode: null,
                message: error.message,
                retryable: false,
            }, buildMeta(scope)),
        }
    }
    return {
        status: 500,
        payload: failEnvelope<CloudbaseInfoData, string>(scope.requestId, 'cloudbase/info', {
            code: 'INTERNAL_ERROR',
            errcode: null,
            message: '云开发信息查询失败',
            retryable: false,
        }, buildMeta(scope)),
    }
}

/** 错误归一器 */
const normalizeError = createEnvelopeNormalizer<CloudbaseInfoPayload, CloudbaseInfoScope>({
    mapError: (error, scope): NormalizedFailure<CloudbaseInfoPayload> => fallbackFailure(error, scope),
    fallback: (error, scope): NormalizedFailure<CloudbaseInfoPayload> => fallbackFailure(error, scope),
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
