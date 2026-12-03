/**
 * 云开发信息处理：对外提供 GET /cloudbase/info，返回环境、套餐与资源点用量。
 * 复用约定：会话校验来自共享 device-auth 域，业务数据来自 lib/usage.service.ts，
 * 响应由 lib/response 统一组装；路径与方法判定由统一入口的路由表承担，本模块只处理业务。
 * 关键约束：未通过设备会话校验不得读取用量；通过后过设备访问闸门（qps/burst 与日配额）；
 * 响应只含白名单 DTO，不回显令牌、密钥、环境原始响应或堆栈。
 */
import { type DispatchResult, extractBearerToken, type CloudFunctionRequest } from '../../../packages/runtime/src/middleware'
import { getConfig } from '../lib/config'
import { verifyCloudbaseInfoSession } from '../lib/deviceAuth'
import { guardDeviceAccess } from '../lib/quotaGuard'
import { failResult, okResult, type RoutePayload, type RouteScope } from '../lib/response'
import { CloudbaseInfoService, type CloudbaseInfoData } from '../lib/usage.service'

/** 对外动作名 */
const ACTION = 'cloudbase/info'

/** 响应包络 */
type CloudbaseInfoPayload = RoutePayload<CloudbaseInfoData>

/** 处理云开发信息查询：只接受 GET，先校验 Bearer 会话再查询用量 */
export async function handleInfo(
    request: CloudFunctionRequest,
    scope: RouteScope,
): Promise<DispatchResult<CloudbaseInfoPayload>> {
    scope.action = ACTION
    if (request.method !== 'GET') {
        return failResult<CloudbaseInfoData>(scope, ACTION, 405, 'METHOD_NOT_ALLOWED', '该路径只接受 GET')
    }
    const token = extractBearerToken(request.headers['authorization'] ?? '')
    if (token === null) {
        return failResult<CloudbaseInfoData>(scope, ACTION, 401, 'AUTH_INVALID', '缺少或错误的会话凭据')
    }
    const config = getConfig()
    const auth = await verifyCloudbaseInfoSession(token)
    await guardDeviceAccess(auth.client, ACTION)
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
