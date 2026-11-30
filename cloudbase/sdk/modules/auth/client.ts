/**
 * CloudBase 客户端认证服务：登录、注册、会话与用户资料管理。
 * 复用约定：所有 Auth API 经统一 invoke 解包 { data, error } 并归一化异常与重试。
 * 关键约束：auth 实例必须同步获取且禁止 await；onAuthStateChange 返回取消订阅函数。
 */
import type { SdkAuth } from '../../core'
import type {
    AuthStateEvent,
    OAuthCredentials,
    OtpCredentials,
    PasswordCredentials,
    UpdateUserParams,
    VerifyCodeResult,
} from '../../types'
import { CloudBaseSdkError, invokeMethod, isFunction, isRecord, unwrapResponse, withRetry } from '../../core'

/** 登录结果（归一化） */
export interface SignInResult {
    user: unknown
    session: unknown
}

/**
 * 客户端认证门面。
 * 通过 CloudBaseApp 获取 auth 实例，所有方法均返回 Promise，调用方直接 await 方法结果，
 * 绝不可将 auth 实例本身作为 Promise 使用。
 */
export class AuthClient {
    private readonly getAuth: () => SdkAuth

    constructor(getAuth: () => SdkAuth) {
        this.getAuth = getAuth
    }

    /** 安全调用 auth 方法：按名取方法并校验，解包响应，网络/系统错误走重试 */
    private async invoke<T>(method: string, ...args: unknown[]): Promise<T> {
        const auth = this.getAuth()
        const target: Record<string, unknown> = isRecord(auth) ? auth : {}
        const response: unknown = await withRetry(() =>
            Promise.resolve(invokeMethod(target, method, args, { code: 'AUTH_METHOD_NOT_SUPPORTED', category: 'auth' })),
        )
        return unwrapResponse<T>(response, 'auth', true)
    }

    /** 邮箱密码注册 */
    async signUp(credentials: PasswordCredentials): Promise<VerifyCodeResult> {
        return this.invoke<VerifyCodeResult>('signUp', credentials)
    }

    /** 邮箱密码登录 */
    async signInWithPassword(credentials: PasswordCredentials): Promise<SignInResult> {
        return this.invoke<SignInResult>('signInWithPassword', credentials)
    }

    /** 手机验证码登录 */
    async signInWithOtp(credentials: OtpCredentials): Promise<SignInResult> {
        return this.invoke<SignInResult>('signInWithOtp', credentials)
    }

    /** OAuth 第三方登录 */
    async signInWithOAuth(credentials: OAuthCredentials): Promise<SignInResult> {
        return this.invoke<SignInResult>('signInWithOAuth', credentials)
    }

    /** 匿名登录 */
    async signInAnonymously(): Promise<SignInResult> {
        return this.invoke<SignInResult>('signInAnonymously')
    }

    /** 自定义票据登录（ticket 由服务端签发） */
    async signInWithCustomTicket(ticket: string): Promise<SignInResult> {
        return this.invoke<SignInResult>('signInWithCustomTicket', { ticket })
    }

    /** 发送验证码，返回 messageId 与 verifyOtp 回调 */
    async sendOtp(phone: string): Promise<VerifyCodeResult> {
        return this.invoke<VerifyCodeResult>('signInWithOtp', { phone })
    }

    /** 获取当前会话 */
    async getSession(): Promise<unknown> {
        return this.invoke<unknown>('getSession')
    }

    /** 刷新会话 */
    async refreshSession(): Promise<SignInResult> {
        return this.invoke<SignInResult>('refreshSession')
    }

    /** 退出登录 */
    async signOut(): Promise<void> {
        await this.invoke<unknown>('signOut')
    }

    /** 获取当前用户资料 */
    async getUser(): Promise<unknown> {
        return this.invoke<unknown>('getUser')
    }

    /** 更新当前用户资料 */
    async updateUser(params: UpdateUserParams): Promise<unknown> {
        return this.invoke<unknown>('updateUser', params)
    }

    /** 删除当前用户 */
    async deleteUser(): Promise<void> {
        await this.invoke<unknown>('deleteUser')
    }

    /** 邮箱重置密码 */
    async resetPasswordForEmail(email: string, redirectTo?: string): Promise<unknown> {
        return this.invoke<unknown>('resetPasswordForEmail', { email, ...(redirectTo ? { redirectTo } : {}) })
    }

    /** 重发验证码 */
    async resend(type: string, target: string): Promise<unknown> {
        return this.invoke<unknown>('resend', { type, target })
    }

    /** 校验验证码 */
    async verifyOtp(params: { phone?: string; email?: string; code: string }): Promise<SignInResult> {
        return this.invoke<SignInResult>('verifyOtp', params)
    }

    /**
     * 获取访问令牌，兼容 SDK 的 string 与 { accessToken } 两种返回形态。
     * @returns token 字符串；无法解析时返回 null
     */
    async getAccessToken(): Promise<string | null> {
        const result: unknown = await this.invoke<unknown>('getAccessToken')
        if (typeof result === 'string') return result
        if (isRecord(result) && typeof result['accessToken'] === 'string') {
            return result['accessToken']
        }
        return null
    }

    /**
     * 订阅认证状态变化。
     * @param callback 状态变化回调
     * @returns 取消订阅函数
     */
    onAuthStateChange(callback: (event: AuthStateEvent) => void): () => void {
        const auth = this.getAuth()
        const fn: unknown = Reflect.get(auth, 'onAuthStateChange')
        if (!isFunction(fn)) {
            throw new CloudBaseSdkError('AUTH_METHOD_NOT_SUPPORTED:onAuthStateChange', 'auth', '当前 SDK 不支持状态订阅')
        }
        const subscription: unknown = Reflect.apply(fn, auth, [(event: unknown): void => {
            if (!isRecord(event)) return
            const user = event['user']
            const isLoggedIn = event['isLoggedIn'] === true || (user !== null && user !== undefined)
            callback({
                event: typeof event['event'] === 'string' ? event['event'] : 'UNKNOWN',
                user,
                isLoggedIn,
            })
        }])
        // SDK 返回形态可能为 { data: { subscription: { unsubscribe } } } 或直接 subscription
        const payload = isRecord(subscription) && isRecord(subscription['data']) ? subscription['data'] : subscription
        const holder = isRecord(payload) && isRecord(payload['subscription']) ? payload['subscription'] : payload
        const unsubscribe = isRecord(holder) ? holder['unsubscribe'] : undefined
        return () => {
            if (isFunction(unsubscribe)) Reflect.apply(unsubscribe, holder, [])
        }
    }
}
