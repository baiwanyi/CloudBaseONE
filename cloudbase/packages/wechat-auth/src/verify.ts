/**
 * 设备鉴权校验层：A 类签名验签、B 类会话校验、动作与资源范围授权、失败组合锁定。
 * 复用约定：签名规范化串与客户端 proxySigner 逐字符一致；摘要比较走 middleware 的
 * isEqualDigest；滑动窗口计数器与会话活跃时间更新复用公共能力和生命周期服务。
 * 关键约束：签名失败错误粗粒度，不区分密钥错与签名错；锁定维度是 clientId 与来源 IP 组合；
 * 动作授权默认拒绝，裸 `*` 视为非法配置。
 */
import { hasIllegalWildcard, isAccountAllowed, isActionAllowed } from './authorization'
import { DEVICE_AUTH_COLLECTIONS, LOCK_DURATION_MS } from './constants'
import { authForbidden, authInvalid, rateLimited } from './errors'
import { createSignatureLockout, resetSignatureLockout } from './lockout'
import { SIGNATURE_MESSAGES, SESSION_MESSAGES } from './messages'
import { assertSignatureShape, isSignatureValid, readClientSecrets } from './signature'
import type { DeviceAuthLifecycle } from './service'
import type { ClientRecord, DeviceAuthConfig, DeviceAuthStore, SignatureRequestInput, SessionRequestInput, AuthContext, SessionAuthContext, SessionRecord } from './types'
import { sha256Hex } from '../../runtime/src/middleware'

/** 设备鉴权校验接口 */
export interface DeviceAuthVerification {
    readonly verifySignatureRequest: (input: SignatureRequestInput) => Promise<AuthContext>
    readonly verifySessionRequest: (input: SessionRequestInput) => Promise<SessionAuthContext>
    readonly toSessionId: (sessionToken: string) => string
    readonly isActionAllowed: (patterns: readonly string[], action: string) => boolean
    readonly hasIllegalWildcard: (client: { readonly actions: readonly string[] }) => boolean
    readonly resetFailureTable: () => void
}

/** 收口设备可用性与动作/账号授权判定，签名与会话两个校验通道共用同一口径 */
function assertClientUsable(client: ClientRecord, action: string | null, account: string | null): void {
    if (client.status !== 'active') throw authForbidden(SIGNATURE_MESSAGES.deviceDisabled)
    if (action !== null && !isActionAllowed(client.actions, action)) {
        throw authForbidden(SESSION_MESSAGES.actionForbidden(action))
    }
    if (account !== null && !isAccountAllowed(client.accounts, account)) {
        throw authForbidden(SESSION_MESSAGES.accountForbidden(account))
    }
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
    return {
        _id: sessionId,
        clientId,
        deviceId: typeof deviceId === 'string' ? deviceId : '',
        status: 'active',
        refreshHash: typeof refreshHash === 'string' ? refreshHash : '',
        expiresAt,
        refreshExpiresAt: typeof refreshExpiresAt === 'number' ? refreshExpiresAt : expiresAt,
        lastSeenAt: typeof lastSeenAt === 'number' ? lastSeenAt : 0,
        ua: typeof ua === 'string' ? ua : '',
        createdAt: typeof createdAt === 'number' ? createdAt : 0,
    }
}

/** 重置失败计数与锁定状态：仅测试使用 */
export function resetFailureTable(): void {
    resetSignatureLockout()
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

    const lockout = createSignatureLockout()

    return {
        async verifySignatureRequest(input): Promise<AuthContext> {
            assertSignatureShape(input, config.signatureWindowSeconds)
            const { clientId, nonce, rawBody, clientIp } = input
            const clientRead = await store.getClient(clientId)
            if (clientRead.record === null) throw authInvalid(SIGNATURE_MESSAGES.credentialInvalid)
            const client = clientRead.record
            const secrets = readClientSecrets(client, config.masterKeys)
            const bodyDigest = sha256Hex(rawBody)
            const key = failureKey(clientId, clientIp)
            if (!isSignatureValid(input, secrets, bodyDigest)) {
                if (lockout.isLocked(key)) throw rateLimited(Math.ceil(LOCK_DURATION_MS / 1000), SIGNATURE_MESSAGES.signatureLocked)
                lockout.noteFailure(key)
                throw authInvalid(SIGNATURE_MESSAGES.signatureMismatch)
            }

            assertClientUsable(client, null, null)
            if (lockout.isLocked(key)) throw rateLimited(Math.ceil(LOCK_DURATION_MS / 1000), SIGNATURE_MESSAGES.signatureLocked)
            const expireAt = Date.now() + 2 * config.signatureWindowSeconds * 1000 + 60_000
            const isNonceFresh = await store.insertDoc(DEVICE_AUTH_COLLECTIONS.nonces, `${clientId}:${nonce}`, {
                clientId,
                nonce,
                createdAt: Date.now(),
                expireAt,
            })
            if (!isNonceFresh) {
                lockout.noteFailure(key)
                throw authInvalid(SIGNATURE_MESSAGES.nonceReplay)
            }
            lockout.clear(key)

            return {
                kind: 'signature',
                client,
                session: null,
                bodyDigest,
                isConfigIllegal: hasIllegalWildcard(client.actions),
                isDegraded: clientRead.isDegraded,
            }
        },

        async verifySessionRequest(input): Promise<SessionAuthContext> {
            const { sessionToken, action, account } = input
            if (sessionToken.length === 0) throw authInvalid(SESSION_MESSAGES.tokenMissing)
            const sessionId = sha256Hex(sessionToken)
            const rawSession = await store.getDoc(DEVICE_AUTH_COLLECTIONS.sessions, sessionId)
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
            if (clientRead.record === null) throw authInvalid(SESSION_MESSAGES.deviceMissing)
            const client = clientRead.record
            assertClientUsable(client, action, account)

            const session = toSessionRecord(rawSession, sessionId, sessionClientId, sessionExpiresAt)
            void lifecycle.touchSession(sessionId, session.lastSeenAt).catch(() => {})
            return {
                kind: 'session',
                client,
                session,
                bodyDigest: '',
                isConfigIllegal: hasIllegalWildcard(client.actions),
                isDegraded: clientRead.isDegraded,
            }
        },

        toSessionId(sessionToken): string {
            return sha256Hex(sessionToken)
        },

        isActionAllowed,
        hasIllegalWildcard: (client) => hasIllegalWildcard(client.actions),

        resetFailureTable(): void {
            resetSignatureLockout()
        },
    }
}
