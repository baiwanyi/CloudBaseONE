/**
 * 设备鉴权域错误归一：独立错误类型与构造器，错误码保持平台统一子集。
 * 复用约定：文案只取自本域 messages，形状对齐共享包络的 error 子结构；
 * 调用方把本错误映射回自身错误类型时只取公开字段，不传播堆栈。
 * 关键约束：鉴权失败提示必须粗粒度，不区分凭据不存在与密钥错误；限流错误显式携带重试秒数。
 */
import { STATUS_BY_CODE } from './constants'
import { AUTH_MESSAGES } from './messages'
import type { DeviceAuthErrorInit, DeviceAuthErrorKind, DeviceAuthErrorCode } from './types'

/** 设备鉴权统一错误：所有失败分支收敛到这一种类型 */
export class DeviceAuthError extends Error {
    public readonly code: DeviceAuthErrorCode
    public readonly status: number
    public readonly retryable: boolean
    public readonly retryAfterSeconds: number | undefined
    public readonly kind: DeviceAuthErrorKind

    public constructor(init: DeviceAuthErrorInit) {
        super(init.message ?? AUTH_MESSAGES.internal)
        this.name = 'DeviceAuthError'
        this.code = init.code
        this.status = init.status ?? STATUS_BY_CODE[init.code]
        this.retryable = init.retryable ?? false
        this.retryAfterSeconds = init.retryAfterSeconds
        this.kind = init.kind ?? defaultKind(init.code)
    }

    /** 同包/同模块实例判定：跨 realm 或重复安装时 instanceof 会失效 */
    public static is(error: unknown): error is DeviceAuthError {
        return error instanceof DeviceAuthError
    }
}

/** 错误码默认分类 */
function defaultKind(code: DeviceAuthErrorCode): DeviceAuthErrorKind {
    if (code === 'BAD_REQUEST') return 'input'
    if (code === 'AUTH_INVALID' || code === 'AUTH_REVOKED') return 'auth'
    if (code === 'AUTH_FORBIDDEN') return 'authz'
    if (code === 'RATE_LIMITED') return 'quota'
    return 'internal'
}

/** 请求参数错误 */
export function badRequest(message: string): DeviceAuthError {
    return new DeviceAuthError({ code: 'BAD_REQUEST', message, kind: 'input' })
}

/** 未认证或会话失效 */
export function authInvalid(message: string): DeviceAuthError {
    return new DeviceAuthError({ code: 'AUTH_INVALID', message, kind: 'auth' })
}

/** 已认证但无权限 */
export function authForbidden(message: string): DeviceAuthError {
    return new DeviceAuthError({ code: 'AUTH_FORBIDDEN', message, kind: 'authz' })
}

/** 限流，带重试秒数 */
export function rateLimited(retryAfterSeconds: number, message: string): DeviceAuthError {
    return new DeviceAuthError({ code: 'RATE_LIMITED', message, retryable: true, retryAfterSeconds, kind: 'quota' })
}

/** 内部故障 */
export function internalError(message: string): DeviceAuthError {
    return new DeviceAuthError({ code: 'INTERNAL_ERROR', message, kind: 'internal' })
}
