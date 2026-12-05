/**
 * 公众号函数设备会话守卫：校验设备会话 Bearer 令牌并回填作用域，供代理面三条路由共用。
 * 复用约定：Bearer 解析与错误类型取自 runtime/middleware，会话校验取自 lib/deviceAuth；
 * 错误统一抛 WechatRequestError，由入口归一成六字段包络。
 * 关键约束：令牌只用于查会话，不写入作用域或日志；降级设备禁止写操作；
 * 动作名固定为 cloudbase/* 下的平台授权，避免存量设备档案批量改授权。
 */
import type { WechatScope } from './context'
import { assertNotDegraded, DeviceAuthError } from '../../../packages/device-auth/src'
import { extractBearerToken, type HttpGuard } from '../../../packages/runtime/src/middleware'
import { verifyDeviceSession } from '../lib/deviceAuth'
import { MESSAGES } from '../lib/messages'
import { WechatRequestError } from '../lib/response'

/** 创建设备会话守卫：action 用于授权判定，isWrite 时拒绝降级设备 */
export function createDeviceSessionGuard(action: string, isWrite: boolean): HttpGuard<WechatScope> {
    return async (request, scope): Promise<void> => {
        const token = extractBearerToken(request.headers['authorization'] ?? '')
        if (token === null) {
            throw new WechatRequestError(401, 'AUTH_INVALID', MESSAGES.authMissing)
        }
        let auth: Awaited<ReturnType<typeof verifyDeviceSession>>
        try {
            auth = await verifyDeviceSession(token, action, null)
        } catch (cause) {
            if (cause instanceof DeviceAuthError) {
                const status = cause.status === 401 || cause.status === 403 ? cause.status : 401
                throw new WechatRequestError(status, 'AUTH_INVALID', cause.message)
            }
            throw cause
        }
        if (isWrite) assertNotDegraded(auth)
        scope.authMode = 'public'
        scope.keyId = null
        scope.action = action
    }
}
