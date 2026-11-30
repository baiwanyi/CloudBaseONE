/**
 * CloudBase 服务端认证管理：签发自定义登录票据、按 uid 查询与维护用户。
 * 复用约定：通过 CloudBaseApp 获取 auth 实例，统一解包响应并包装网络类重试。
 * 关键约束：createTicket 依赖服务端私钥配置；查无此人返回 null，调用异常抛 CloudBaseSdkError。
 */
import type { SdkAuth } from '../../core'
import type { UpdateUserParams } from '../../types'
import { CloudBaseSdkError, invokeMethod, isNotFoundErrorCode, isRecord, unwrapResponse, withRetry } from '../../core'

/** 服务端认证管理门面 */
export class AuthAdmin {
    private readonly getAuth: () => SdkAuth

    constructor(getAuth: () => SdkAuth) {
        this.getAuth = getAuth
    }

    /** 调用服务端 auth 方法并解包 */
    private async invoke<T>(method: string, ...args: unknown[]): Promise<T> {
        const auth = this.getAuth()
        const target: Record<string, unknown> = isRecord(auth) ? auth : {}
        const response: unknown = await withRetry(() =>
            Promise.resolve(invokeMethod(target, method, args, {
                code: 'AUTH_ADMIN_METHOD_NOT_SUPPORTED',
                category: 'auth',
            })),
        )
        return unwrapResponse<T>(response, 'auth', true)
    }

    /**
     * 签发自定义登录票据。
     * @param uid 用户唯一标识
     * @param expiresIn 有效期秒数，默认 3600
     * @returns 票据字符串
     */
    async createTicket(uid: string, expiresIn = 3600): Promise<string> {
        const result: unknown = await this.invoke<unknown>('createTicket', uid, expiresIn)
        if (typeof result === 'string') return result
        if (isRecord(result) && typeof result['ticket'] === 'string') return result['ticket']
        throw new CloudBaseSdkError('TICKET_INVALID', 'auth', '签发票据返回结构无效')
    }

    /**
     * 按 uid 查询用户信息。
     * @returns 用户信息；查无此人返回 null
     */
    async getUserByUid(uid: string): Promise<Record<string, unknown> | null> {
        try {
            const result: unknown = await this.invoke<unknown>('getUserByUid', uid)
            return readUserInfo(result)
        } catch (error) {
            if (isNotFoundErrorCode(error)) return null
            throw error
        }
    }

    /** 按 uid 更新用户资料 */
    async updateUser(uid: string, params: UpdateUserParams): Promise<void> {
        await this.invoke<unknown>('updateUser', { uid, ...params })
    }

    /** 按 uid 删除用户 */
    async deleteUser(uid: string): Promise<void> {
        await this.invoke<unknown>('deleteUser', uid)
    }
}

/** 从多种 SDK 返回形态中提取用户信息 */
function readUserInfo(result: unknown): Record<string, unknown> | null {
    if (isRecord(result)) {
        const nested = result['userInfo']
        if (isRecord(nested)) return nested
        if (Array.isArray(result['data'])) {
            const first: unknown = result['data'][0]
            return isRecord(first) ? first : null
        }
        if (typeof result['uid'] === 'string') return result
        if (result['userInfo'] === null) return null
    }
    if (Array.isArray(result)) {
        const first: unknown = result[0]
        return isRecord(first) ? first : null
    }
    return null
}
