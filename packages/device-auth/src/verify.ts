/**
 * 设备鉴权校验层：A 类签名验签、B 类会话校验、动作与资源范围授权、失败组合锁定。
 * 复用约定：签名规范化串与客户端 proxySigner 逐字符一致；摘要比较走 middleware 的
 * isEqualDigest；滑动窗口计数器与会话活跃时间更新复用公共能力和生命周期服务。
 * 关键约束：签名失败错误粗粒度，不区分密钥错与签名错；锁定维度是 clientId 与来源 IP 组合；
 * 重放（nonce 冲突）不计入签名失败，避免截获重放即可锁定合法设备；动作授权默认拒绝，
 * 裸 `*` 视为非法配置并直接拒绝该设备；档案降级时写操作必须经 assertNotDegraded 拦截。
 */
import { hasIllegalWildcard, isAccountAllowed, isActionAllowed } from './authorization'
import { FAILURE_WINDOW_MS, LOCK_DURATION_MS, MAX_SIGNATURE_FAILURES } from './constants'
import { DeviceAuthError, authForbidden, authInvalid, rateLimited } from './errors'
import { createFailureLockout } from './lockout'
import { AUTH_MESSAGES, SESSION_MESSAGES, SIGNATURE_MESSAGES } from './messages'
import { assertSignatureShape, isSignatureValid, readClientSecrets } from './signature'
import type { DeviceAuthLifecycle } from './service'
import type { ClientRecord, DeviceAuthConfig, DeviceAuthStore, SignatureRequestInput, SessionRequestInput, AuthContext, SessionAuthContext, SessionRecord } from './types'
import { runSideEffectDetached, sha256Hex } from '../../runtime/src/middleware'

/** 设备鉴权校验接口 */
export interface DeviceAuthVerification {
    readonly verifySignatureRequest: (input: SignatureRequestInput) => Promise<AuthContext>
    readonly verifySessionRequest: (input: SessionRequestInput) => Promise<SessionAuthContext>
    readonly toSessionId: (sessionToken: string) => string
    readonly isActionAllowed: (patterns: readonly string[], action: string) => boolean
    readonly hasIllegalWildcard: (client: { readonly actions: readonly string[] }) => boolean
}

/** 收口设备可用性与动作/账号授权判定，签名与会话两个校验通道共用同一口径 */
function assertClientUsable(client: ClientRecord, action: string, account: string | null): void {
    if (client.status !== 'active') throw authForbidden(SIGNATURE_MESSAGES.deviceDisabled)
    // 裸 `*` 属人工改坏的配置：默认拒绝会让设备静默失去全部权限，直接拒绝更早暴露问题
    if (hasIllegalWildcard(client.actions)) throw authForbidden(SIGNATURE_MESSAGES.illegalActions)
    if (action.length === 0 || !isActionAllowed(client.actions, action)) {
        throw authForbidden(SESSION_MESSAGES.actionForbidden(action))
    }
    if (!isAccountAllowed(client.accounts, account)) {
        throw authForbidden(SESSION_MESSAGES.accountForbidden(account))
    }
}

/**
 * 降级拦截：档案读取降级时禁止写操作。
 * 降级意味着当前用的是过期缓存，据此签发会话或变更设备状态可能作用在已失效的档案上。
 */
export function assertNotDegraded(context: AuthContext): void {
    if (!context.isDegraded) {
        return
    }
    throw new DeviceAuthError({
        code: 'INTERNAL_ERROR',
        message: AUTH_MESSAGES.degradedWriteBlocked,
        status: 503,
        retryable: true,
        kind: 'internal',
    })
}

/** 把会话原始文档收窄为 SessionRecord，已校验的 clientId 与 expiresAt 由调用方传入 */
function toSessionRecord(
    raw: Record<string, unknown>,
    sessionId: string,
    clientId: string,
    expiresAt: number,
): SessionRecord {
    const deviceId = raw['deviceId']
    const refreshHash = raw['refreshHash']
    const refreshExpiresAt = raw['refreshExpiresAt']
    const lastSeenAt = raw['lastSeenAt']
    const ua = raw['ua']
    const createdAt = raw['createdAt']
    if (typeof deviceId !== 'string' || typeof refreshHash !== 'string') {
        throw authInvalid(SESSION_MESSAGES.incomplete)
    }
    return {
        _id: sessionId,
        clientId,
        deviceId,
        status: 'active',
        refreshHash,
        expiresAt,
        refreshExpiresAt: typeof refreshExpiresAt === 'number' && Number.isFinite(refreshExpiresAt) ? refreshExpiresAt : expiresAt,
        lastSeenAt: typeof lastSeenAt === 'number' && Number.isFinite(lastSeenAt) ? lastSeenAt : 0,
        ua: typeof ua === 'string' ? ua : '',
        createdAt: typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : 0,
    }
}

/** 剩余锁定秒数：向上取整且至少 1 秒，供 Retry-After 与文案使用 */
function secondsUntil(lockedUntil: number): number {
    return Math.max(1, Math.ceil((lockedUntil - Date.now()) / 1000))
}

/** 创建与具体存储实现解耦的校验服务 */
export function createDeviceAuthVerification(
    config: DeviceAuthConfig,
    store: DeviceAuthStore,
    lifecycle: DeviceAuthLifecycle,
): DeviceAuthVerification {
    function failureKey(clientId: string, clientIp: string | null): string {
        return `${clientId}|${clientIp ?? 'unknown'}`
    }

    const lockout = createFailureLockout({
        store: config.lockoutStore,
        namespace: 'signature',
        failureLimit: MAX_SIGNATURE_FAILURES,
        windowMs: FAILURE_WINDOW_MS,
        lockMs: LOCK_DURATION_MS,
    })

    /** 计算 nonce 过期上界并原子占位，返回是否为首次提交 */
    async function claimNonce(clientId: string, nonce: string, timestamp: string, windowSeconds: number): Promise<boolean> {
        const nowMs = Date.now()
        const timestampMs = Number.parseInt(timestamp, 10) * 1000
        // 取服务器时间与请求时间的较小上界，避免远端窗口放大
        const expireAt = Math.min(
            nowMs + 2 * windowSeconds * 1000 + 60_000,
            timestampMs + windowSeconds * 1000 + 60_000,
        )
        return store.insertDoc(config.collections.nonces, `${clientId}:${nonce}`, {
            clientId,
            nonce,
            createdAt: nowMs,
            expireAt,
        })
    }

    return {
        async verifySignatureRequest(input): Promise<AuthContext> {
            assertSignatureShape(input, config.signatureWindowSeconds)
            const { clientId, nonce, rawBody, clientIp, action, account } = input
            const clientRead = await store.getClient(clientId)
            if (clientRead.record === null) throw authInvalid(SIGNATURE_MESSAGES.credentialInvalid)
            const client = clientRead.record
            const secrets = readClientSecrets(client, config.masterKeys)
            const bodyDigest = sha256Hex(rawBody)
            const key = failureKey(clientId, clientIp)
            // 一次读取同时拿到锁定与计数：成功路径据此决定是否需要清除历史失败
            const lockState = await lockout.read(key)
            if (!isSignatureValid(input, secrets, bodyDigest)) {
                if (lockState.lockedUntil !== null) {
                    throw rateLimited(secondsUntil(lockState.lockedUntil), SIGNATURE_MESSAGES.signatureLocked)
                }
                await lockout.noteFailure(key)
                throw authInvalid(SIGNATURE_MESSAGES.signatureMismatch)
            }

            assertClientUsable(client, action, account)
            // 判定前重读锁状态：校验耗时内可能已被并发失败请求锁定
            const latestLockState = await lockout.read(key)
            if (latestLockState.lockedUntil !== null) {
                throw rateLimited(secondsUntil(latestLockState.lockedUntil), SIGNATURE_MESSAGES.signatureLocked)
            }
            const isNonceFresh = await claimNonce(clientId, nonce, input.timestamp, config.signatureWindowSeconds)
            if (!isNonceFresh) {
                // 重放不累计失败：否则截获一次合法请求反复重放即可把正常设备锁死
                throw authInvalid(SIGNATURE_MESSAGES.nonceReplay)
            }
            // 仅清除不高于快照值的失败计数：验签期间并发新增的失败必须保留
            if (lockState.failCount > 0) {
                await lockout.clearIfFailCountAtMost(key, lockState.failCount)
            }

            return {
                kind: 'signature',
                client,
                session: null,
                bodyDigest,
                isDegraded: clientRead.isDegraded,
            }
        },

        async verifySessionRequest(input): Promise<SessionAuthContext> {
            const { sessionToken, action, account } = input
            if (sessionToken.length === 0) throw authInvalid(SESSION_MESSAGES.tokenMissing)
            const sessionId = sha256Hex(sessionToken)
            const rawSession = await store.getDoc(config.collections.sessions, sessionId)
            if (rawSession === null) throw authInvalid(SESSION_MESSAGES.invalid)
            const sessionClientId = rawSession['clientId']
            const sessionStatus = rawSession['status']
            const sessionExpiresAt = rawSession['expiresAt']
            if (typeof sessionClientId !== 'string' || typeof sessionExpiresAt !== 'number') {
                throw authInvalid(SESSION_MESSAGES.incomplete)
            }
            if (sessionStatus !== 'active') throw authInvalid(SESSION_MESSAGES.revoked)
            if (sessionExpiresAt <= Date.now()) throw authInvalid(SESSION_MESSAGES.expired)

            const clientRead = await store.getClient(sessionClientId)
            if (clientRead.record === null) throw authInvalid(SESSION_MESSAGES.invalid)
            const client = clientRead.record
            assertClientUsable(client, action, account)

            const session = toSessionRecord(rawSession, sessionId, sessionClientId, sessionExpiresAt)
            runSideEffectDetached('更新会话活跃时间', () => lifecycle.touchSession(sessionId, session.lastSeenAt))
            return {
                kind: 'session',
                client,
                session,
                bodyDigest: '',
                isDegraded: clientRead.isDegraded,
            }
        },

        toSessionId(sessionToken): string {
            return sha256Hex(sessionToken)
        },

        isActionAllowed,
        hasIllegalWildcard: (client) => hasIllegalWildcard(client.actions),
    }
}
