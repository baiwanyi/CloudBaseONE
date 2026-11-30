/**
 * CloudBase 客户端认证服务：密码/验证码/第三方登录、会话与用户资料管理。
 * 复用约定：所有 Auth API 经统一 invoke 解包 { data, error }；只读方法重试，写方法不重试；
 * 验证码采用官方「回调闭包」机制——signUp / signInWithOtp 返回的 verifyOtp 需在结果上调用。
 * 关键约束：auth 实例必须同步获取且禁止 await；onAuthStateChange 回调签名为 (event, session)。
 */
import type { SdkAuth } from '../../core'
import type {
    AuthSession,
    AuthSessionResult,
    AuthStateChangeCallback,
    AuthUser,
    IdTokenCredentials,
    OAuthCredentials,
    OtpCredentials,
    PasswordCredentials,
    ResetPasswordResult,
    StandaloneVerifyOtpParams,
    UpdateUserParams,
    VerifyOtpCallback,
} from '../../types'
import { CloudBaseSdkError, invokeMethod, isFunction, isRecord, unwrapResponse, withRetry } from '../../core'

/** 会话查询结果：session 为 undefined 表示未登录（官方路由守卫判据） */
export interface AuthSessionState {
    session: AuthSession | null
}

/** 用户查询结果 */
export interface AuthUserState {
    user: AuthUser | null
}

/** 校验非空字符串入参 */
function assertNonEmpty(value: string | undefined, field: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new CloudBaseSdkError('AUTH_INVALID_CREDENTIALS', 'auth', `${field} 不能为空`)
    }
    return value
}

/** 校验密码凭据：email / phone / username 至少提供一个 */
function toPasswordPayload(credentials: PasswordCredentials): Record<string, unknown> {
    assertNonEmpty(credentials.password, 'password')
    const payload: Record<string, unknown> = { password: credentials.password }
    if (credentials.email !== undefined) payload['email'] = assertNonEmpty(credentials.email, 'email')
    if (credentials.phone !== undefined) payload['phone'] = assertNonEmpty(credentials.phone, 'phone')
    if (credentials.username !== undefined) payload['username'] = assertNonEmpty(credentials.username, 'username')
    if (payload['email'] === undefined && payload['phone'] === undefined && payload['username'] === undefined) {
        throw new CloudBaseSdkError('AUTH_INVALID_CREDENTIALS', 'auth', '必须提供 email、phone 或 username 之一')
    }
    return payload
}

/** 校验验证码凭据：email 与 phone 至少提供一个 */
function toOtpPayload(credentials: OtpCredentials): Record<string, unknown> {
    const payload: Record<string, unknown> = {}
    if (credentials.email !== undefined) payload['email'] = assertNonEmpty(credentials.email, 'email')
    if (credentials.phone !== undefined) payload['phone'] = assertNonEmpty(credentials.phone, 'phone')
    if (payload['email'] === undefined && payload['phone'] === undefined) {
        throw new CloudBaseSdkError('AUTH_INVALID_CREDENTIALS', 'auth', '必须提供 email 或 phone')
    }
    if (credentials.shouldCreateUser !== undefined) payload['shouldCreateUser'] = credentials.shouldCreateUser
    return payload
}

/** 把未知值收窄为认证用户 */
function toAuthUser(raw: unknown): AuthUser | null {
    return isRecord(raw) ? raw : null
}

/** 把未知值收窄为认证会话 */
function toAuthSession(raw: unknown): AuthSession | null {
    return isRecord(raw) ? raw : null
}

/** 解包 { data, error } 响应，返回 data 本体 */
function unwrapAuthResponse(response: unknown): unknown {
    if (isRecord(response) && isRecord(response['error'])) {
        throw CloudBaseSdkError.from(response['error'])
    }
    return isRecord(response) && 'data' in response ? response['data'] : response
}

/**
 * 归一认证结果为 { user, session, verifyOtp }。
 * 官方 signUp / signInWithOtp 在 data 上返回 verifyOtp 闭包，必须原样保留，
 * 否则调用方只能改用需要 messageId 的独立 verifyOtp 接口。
 */
function toSessionResult(raw: unknown): AuthSessionResult {
    const record = isRecord(raw) ? raw : {}
    const verifyOtp = isFunction(record['verifyOtp'])
        ? createVerifyOtpCallback(record['verifyOtp'])
        : undefined
    return {
        user: toAuthUser(record['user']),
        session: toAuthSession(record['session']),
        ...(verifyOtp === undefined ? {} : { verifyOtp }),
    }
}

/** 把底层 verifyOtp 闭包包装为归一类型，并统一异常与重试 */
function createVerifyOtpCallback(fn: (...args: unknown[]) => unknown): VerifyOtpCallback {
    return async (params): Promise<AuthSessionResult> => {
        assertNonEmpty(params.token, 'token')
        const response: unknown = await withRetry(() => Promise.resolve(fn({ token: params.token })))
        return toSessionResult(unwrapAuthResponse(response))
    }
}

/**
 * 客户端认证门面。
 * 通过 CloudBaseApp 获取 auth 实例，所有方法返回 Promise；绝不可把 auth 实例本身当作 Promise。
 */
export class AuthClient {
    private readonly getAuth: () => SdkAuth

    constructor(getAuth: () => SdkAuth) {
        this.getAuth = getAuth
    }

    /** 安全调用 auth 方法：按名取方法并校验后解包响应；写操作不自动重试，避免重复发码/注册 */
    private async invoke<T>(method: string, ...args: unknown[]): Promise<T> {
        const response: unknown = await Promise.resolve(this.callAuth(method, args))
        return unwrapResponse<T>(response, 'auth', true)
    }

    /** 只读方法调用：网络/系统错误可安全重试 */
    private async invokeRead<T>(method: string, ...args: unknown[]): Promise<T> {
        const response: unknown = await withRetry(() => Promise.resolve(this.callAuth(method, args)))
        return unwrapResponse<T>(response, 'auth', true)
    }

    /** 在 auth 实例上执行方法并返回原始响应 */
    private callAuth(method: string, args: readonly unknown[]): unknown {
        const auth = this.getAuth()
        const target: Record<string, unknown> = isRecord(auth) ? auth : {}
        return invokeMethod(target, method, args, { code: 'AUTH_METHOD_NOT_SUPPORTED', category: 'auth' })
    }

    /**
     * 邮箱/手机号/用户名注册：官方流程为「发送验证码 → data.verifyOtp({ token })」。
     * @param credentials 标识符与密码
     * @returns 用户、会话与验证码校验闭包
     */
    async signUp(credentials: PasswordCredentials): Promise<AuthSessionResult> {
        const raw = await this.invoke<unknown>('signUp', toPasswordPayload(credentials))
        return toSessionResult(raw)
    }

    /**
     * 密码登录：官方 signInWithPassword({ username | email, password })。
     * @param credentials 标识符与密码
     * @returns 用户与会话
     */
    async signInWithPassword(credentials: PasswordCredentials): Promise<AuthSessionResult> {
        const raw = await this.invoke<unknown>('signInWithPassword', toPasswordPayload(credentials))
        return toSessionResult(raw)
    }

    /**
     * 验证码登录（免密）：官方 signInWithOtp({ email | phone, shouldCreateUser })。
     * @param credentials 邮箱或手机号
     * @returns 用户、会话与验证码校验闭包
     */
    async signInWithOtp(credentials: OtpCredentials): Promise<AuthSessionResult> {
        const raw = await this.invoke<unknown>('signInWithOtp', toOtpPayload(credentials))
        return toSessionResult(raw)
    }

    /**
     * 独立校验验证码：仅在丢失回调闭包时使用，必须显式传 messageId。
     * @param params token、messageId 与可选类型
     * @returns 用户与会话
     */
    async verifyOtp(params: StandaloneVerifyOtpParams): Promise<AuthSessionResult> {
        assertNonEmpty(params.token, 'token')
        assertNonEmpty(params.messageId, 'messageId')
        const raw = await this.invoke<unknown>('verifyOtp', {
            token: params.token,
            messageId: params.messageId,
            ...(params.type === undefined ? {} : { type: params.type }),
            ...(params.phone === undefined ? {} : { phone: params.phone }),
            ...(params.email === undefined ? {} : { email: params.email }),
        })
        return toSessionResult(raw)
    }

    /** 第三方 IdToken 登录（官方 signInWithIdToken） */
    async signInWithIdToken(credentials: IdTokenCredentials): Promise<AuthSessionResult> {
        assertNonEmpty(credentials.provider, 'provider')
        assertNonEmpty(credentials.token, 'token')
        const raw = await this.invoke<unknown>('signInWithIdToken', {
            provider: credentials.provider,
            token: credentials.token,
            ...(credentials.nonce === undefined ? {} : { nonce: credentials.nonce }),
        })
        return toSessionResult(raw)
    }

    /** OAuth 第三方登录（跳转式） */
    async signInWithOAuth(credentials: OAuthCredentials): Promise<AuthSessionResult> {
        assertNonEmpty(credentials.provider, 'provider')
        const raw = await this.invoke<unknown>('signInWithOAuth', credentials)
        return toSessionResult(raw)
    }

    /** 匿名登录：仅用于显式公开的非用户数据演示，默认关闭 */
    async signInAnonymously(): Promise<AuthSessionResult> {
        const raw = await this.invoke<unknown>('signInAnonymously')
        return toSessionResult(raw)
    }

    /** 自定义票据登录（ticket 由服务端签发） */
    async signInWithCustomTicket(ticket: string): Promise<AuthSessionResult> {
        assertNonEmpty(ticket, 'ticket')
        const raw = await this.invoke<unknown>('signInWithCustomTicket', { ticket })
        return toSessionResult(raw)
    }

    /**
     * 获取当前会话：未登录时 session 为 null（官方路由守卫判据）。
     */
    async getSession(): Promise<AuthSessionState> {
        const raw = await this.invokeRead<unknown>('getSession')
        const record = isRecord(raw) ? raw : {}
        // 兼容 { session } 包裹与直接返回 session 两种形态
        return { session: 'session' in record ? toAuthSession(record['session']) : toAuthSession(raw) }
    }

    /**
     * 注入外部会话（官方 setSession），用于服务端渲染或跨端迁移。
     * @param session 至少包含 accessToken 与 refreshToken
     */
    async setSession(session: AuthSession): Promise<AuthSessionState> {
        if (session.accessToken === undefined && session.refreshToken === undefined) {
            throw new CloudBaseSdkError('AUTH_INVALID_CREDENTIALS', 'auth', 'setSession 需要 accessToken 或 refreshToken')
        }
        const raw = await this.invoke<unknown>('setSession', session)
        const record = isRecord(raw) ? raw : {}
        return { session: toAuthSession(record['session']) }
    }

    /** 刷新会话 */
    async refreshSession(): Promise<AuthSessionResult> {
        const raw = await this.invoke<unknown>('refreshSession')
        return toSessionResult(raw)
    }

    /** 退出登录 */
    async signOut(): Promise<void> {
        await this.invoke<unknown>('signOut')
    }

    /** 获取当前用户资料（不作为登录态判据，判据用 getSession） */
    async getUser(): Promise<AuthUserState> {
        const raw = await this.invokeRead<unknown>('getUser')
        const record = isRecord(raw) ? raw : {}
        // 兼容 { user } 包裹与直接返回用户对象两种形态
        return { user: 'user' in record ? toAuthUser(record['user']) : toAuthUser(raw) }
    }

    /**
     * 更新当前用户资料。
     * @param params 邮箱/手机号/密码或自定义数据；重置密码时传 nonce + password
     */
    async updateUser(params: UpdateUserParams): Promise<AuthUserState> {
        const raw = await this.invoke<unknown>('updateUser', params)
        const record = isRecord(raw) ? raw : {}
        return { user: toAuthUser(record['user']) }
    }

    /** 删除当前用户 */
    async deleteUser(): Promise<void> {
        await this.invoke<unknown>('deleteUser')
    }

    /**
     * 发送重置密码验证码：返回 data.updateUser({ nonce, password }) 闭包。
     * @param email 邮箱账号
     * @param redirectTo 可选回跳地址
     */
    async resetPasswordForEmail(email: string, redirectTo?: string): Promise<ResetPasswordResult> {
        assertNonEmpty(email, 'email')
        const raw = await this.invoke<unknown>(
            'resetPasswordForEmail',
            { email, ...(redirectTo === undefined ? {} : { redirectTo }) },
        )
        return toResetPasswordResult(raw)
    }

    /** 重发验证码（官方 resend：按类型传 email 或 phone） */
    async resend(params: { type: 'sms' | 'email'; email?: string; phone?: string }): Promise<void> {
        const payload: Record<string, unknown> = { type: params.type }
        if (params.type === 'email') payload['email'] = assertNonEmpty(params.email, 'email')
        if (params.type === 'sms') payload['phone'] = assertNonEmpty(params.phone, 'phone')
        await this.invoke<unknown>('resend', payload)
    }

    /**
     * 获取访问令牌，兼容 SDK 的 string 与 { accessToken } 两种返回形态。
     * @returns token 字符串；无法解析时返回 null
     */
    async getAccessToken(): Promise<string | null> {
        const result: unknown = await this.invokeRead<unknown>('getAccessToken')
        if (typeof result === 'string') return result
        if (isRecord(result) && typeof result['accessToken'] === 'string') {
            return result['accessToken']
        }
        return null
    }

    /**
     * 订阅认证状态变化：官方签名为 (event, session)。
     * @param callback 状态回调，event 取值见 AuthStateChangeEvent 注释
     * @returns 取消订阅函数
     */
    onAuthStateChange(callback: AuthStateChangeCallback): () => void {
        const auth = this.getAuth()
        const fn: unknown = Reflect.get(auth, 'onAuthStateChange')
        if (!isFunction(fn)) {
            throw new CloudBaseSdkError('AUTH_METHOD_NOT_SUPPORTED:onAuthStateChange', 'auth', '当前 SDK 不支持状态订阅')
        }
        const subscription: unknown = Reflect.apply(fn, auth, [(event: unknown, session: unknown): void => {
            callback(typeof event === 'string' ? event : 'UNKNOWN', toAuthSession(session))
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

/** 归一重置密码结果：保留官方 data.updateUser 闭包 */
function toResetPasswordResult(raw: unknown): ResetPasswordResult {
    const record = isRecord(raw) ? raw : {}
    const updateUser = record['updateUser']
    if (!isFunction(updateUser)) return {}
    return {
        updateUser: async (params): Promise<AuthSessionResult> => {
            assertNonEmpty(params.nonce, 'nonce')
            assertNonEmpty(params.password, 'password')
            const response: unknown = await withRetry(() =>
                Promise.resolve(updateUser({ nonce: params.nonce, password: params.password })),
            )
            return toSessionResult(unwrapAuthResponse(response))
        },
    }
}
