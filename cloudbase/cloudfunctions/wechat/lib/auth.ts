/**
 * 主体校验层：A 类签名请求验签、B 类会话请求校验、动作与账号双授权、失败组合锁定。
 * 复用约定：签名规范化串 `clientId\ntimestamp\nnonce\nsha256(rawBody)` 与客户端 proxySigner
 * 逐字符一致；摘要比较一律走 isEqualDigest（常量时间），禁止 `===`；失败计数复用
 * cloudbase/middleware 的实例滑动窗口计数器；会话校验成功后异步更新 lastSeenAt，
 * 使同设备多会话的 LRU 淘汰按真实活跃度而非创建时间。
 * 关键约束：签名失败的错误一律粗粒度（不区分「密钥错」与「签名错」），避免形成探测通道；
 * 锁定维度是「clientId + 来源 IP」组合——只按 clientId 锁会让他人用公开的 clientId 锁死合法设备；
 * 锁定状态只在实例内存维护（与 IP 滑窗同口径，多实例按实例数放大），不写进 client 档案——
 * 单值字段无法表达组合维度，写库会丢掉 IP 约束并造成合法设备被锁死。
 */
import { getConfig } from './config'
import {
    CLIENT_ID_PATTERN,
    COLLECTIONS,
    FAILURE_WINDOW_MS,
    LOCK_DURATION_MS,
    MAX_FAILURE_ENTRIES,
    MAX_SIGNATURE_FAILURES,
    NONCE_LENGTH,
    SIGNATURE_LENGTH,
    TIMESTAMP_PATTERN,
} from './constants'
import { buildSignatureCanonical, decryptSecret, hmacSha256Hex, isEqualDigest, sha256Hex } from './crypto'
import { ProxyError, authForbidden, authInvalid, badRequest, rateLimited } from './errors'
import { MSG } from './messages'
import { touchSession } from './session'
import { getClient, getDoc, insertDoc } from './store'
import type { AuthContext, ClientRecord, SessionRequestInput, SignatureRequestInput } from '../types'
import { createWindowCounter } from '../../../middleware'

/** 实例内失败计数：键为 `clientId|ip`，与 IP 滑窗一样属实例级，多实例时按实例数放大 */
const failureWindow = createWindowCounter()

/** 组合锁定表：键为 `clientId|ip`，值为解锁时间戳；失败计数由窗口计数器承担，此处只记到期时间 */
const lockTable = new Map<string, number>()

/** 十六进制串（大小写不敏感） */
function isHexOfLength(value: string, length: number): boolean {
    if (value.length !== length) {
        return false
    }
    return /^[0-9a-fA-F]+$/.test(value)
}

/** 组合计数键：clientId 与来源 IP 一起构成锁定维度 */
function failureKey(clientId: string, clientIp: string | null): string {
    return `${clientId}|${clientIp ?? 'unknown'}`
}

/** 记一次签名失败，达到阈值即锁定该组合 */
function recordSignatureFailure(key: string): void {
    const count = failureWindow.bump(key, FAILURE_WINDOW_MS)
    if (count < MAX_SIGNATURE_FAILURES) {
        return
    }
    if (lockTable.size >= MAX_FAILURE_ENTRIES) {
        const oldest = lockTable.keys().next()
        if (!oldest.done) {
            lockTable.delete(oldest.value)
        }
    }
    lockTable.set(key, Date.now() + LOCK_DURATION_MS)
}

/** 该组合是否处于锁定期 */
function isLocked(key: string): boolean {
    const lockedUntil = lockTable.get(key)
    if (lockedUntil === undefined) {
        return false
    }
    if (lockedUntil <= Date.now()) {
        lockTable.delete(key)
        failureWindow.reset(key)
        return false
    }
    return true
}

/** 签名验证通过后清除计数，避免历史失败累积误锁 */
function clearSignatureFailure(key: string): void {
    failureWindow.reset(key)
    lockTable.delete(key)
}

/** 仅供测试重置失败计数与锁定状态 */
export function resetFailureTable(): void {
    failureWindow.clear()
    lockTable.clear()
}

/**
 * 判断动作是否被授权：只支持尾部 `.*` 前缀通配，裸 `*` 视为非法配置（判未授权）。
 * 默认拒绝——未命中任何条目即拒绝，不做宽松兜底。
 */
export function isActionAllowed(patterns: readonly string[], action: string): boolean {
    for (const pattern of patterns) {
        if (pattern === '*') {
            continue
        }
        if (pattern.endsWith('.*')) {
            const prefix = pattern.slice(0, -2)
            if (action === prefix || action.startsWith(`${prefix}.`)) {
                return true
            }
            continue
        }
        if (pattern === action) {
            return true
        }
    }
    return false
}

/** 客户端授权列表是否含裸 `*`：含即判为非法配置，需记录告警 */
export function hasIllegalWildcard(client: ClientRecord): boolean {
    return client.actions.includes('*')
}

/** 解密客户端密钥双槽：当前槽优先，失败再试下一个槽 */
function readClientSecrets(client: ClientRecord): readonly string[] {
    const masterKeys = getConfig().masterKeys
    const secrets: string[] = []
    try {
        secrets.push(decryptSecret(client.secretCipher, masterKeys))
    } catch (error) {
        if (!(error instanceof Error)) {
            throw error
        }
    }
    if (client.secretCipherNext !== null) {
        try {
            secrets.push(decryptSecret(client.secretCipherNext, masterKeys))
        } catch (error) {
            if (!(error instanceof Error)) {
                throw error
            }
        }
    }
    return secrets
}

/**
 * 校验 A 类签名请求，返回已认证的客户端。
 * 校验顺序与文档 5.2.3 一致：头格式 → 时间窗 → 签名 → nonce → 客户端状态 → 组合锁定。
 */
export async function verifySignatureRequest(input: SignatureRequestInput): Promise<AuthContext> {
    const { clientId, timestamp, nonce, signature, rawBody, clientIp } = input
    const isHeaderShaped =
        CLIENT_ID_PATTERN.test(clientId) &&
        TIMESTAMP_PATTERN.test(timestamp) &&
        isHexOfLength(nonce, NONCE_LENGTH) &&
        isHexOfLength(signature, SIGNATURE_LENGTH)
    if (!isHeaderShaped) {
        throw badRequest(MSG.auth.badSignatureHeader)
    }

    const { signatureWindowSeconds } = getConfig()
    const timestampSeconds = Number.parseInt(timestamp, 10)
    const nowSeconds = Math.floor(Date.now() / 1000)
    if (Math.abs(nowSeconds - timestampSeconds) > signatureWindowSeconds) {
        throw authInvalid(MSG.auth.timestampOutOfWindow)
    }

    const clientRead = await getClient(clientId)
    if (clientRead.record === null) {
        // 未登记的 clientId 与密钥错误返回同一提示，不透露该标识是否存在
        throw authInvalid(MSG.auth.credentialInvalid)
    }
    const client = clientRead.record
    const secrets = readClientSecrets(client)
    if (secrets.length === 0) {
        throw new ProxyError({
            code: 'CREDENTIAL_INVALID',
            message: MSG.auth.credentialUndecryptable,
            kind: 'internal',
        })
    }

    const bodyDigest = sha256Hex(rawBody)
    const canonical = buildSignatureCanonical(clientId, timestamp, nonce, bodyDigest)
    let isSignatureValid = false
    for (const secret of secrets) {
        if (isEqualDigest(hmacSha256Hex(secret, canonical), signature)) {
            isSignatureValid = true
            break
        }
    }
    const key = failureKey(clientId, clientIp)
    if (!isSignatureValid) {
        recordSignatureFailure(key)
        // 粗粒度提示：不区分「密钥错」与「签名错」，避免形成 clientSecret 探测通道
        throw authInvalid(MSG.auth.signatureMismatch)
    }

    const expireAt = Date.now() + 2 * signatureWindowSeconds * 1000 + 60_000
    const isNonceFresh = await insertDoc(COLLECTIONS.nonces, `${clientId}:${nonce}`, {
        clientId,
        nonce,
        createdAt: Date.now(),
        expireAt,
    })
    if (!isNonceFresh) {
        recordSignatureFailure(key)
        throw authInvalid(MSG.auth.nonceReplay)
    }

    if (client.status !== 'active') {
        throw authForbidden(MSG.auth.deviceDisabled)
    }
    // 组合锁定只在实例内存维护（与 IP 滑窗同口径，多实例按实例数放大），不写入 client 档案：
    // 单个 lockedUntil 字段无法表达「clientId + IP」组合，写入会丢掉 IP 维度并让他人锁死合法设备。
    if (isLocked(key)) {
        throw rateLimited(Math.ceil(LOCK_DURATION_MS / 1000), MSG.auth.signatureLocked)
    }
    clearSignatureFailure(key)

    return {
        kind: 'signature',
        client,
        session: null,
        bodyDigest,
        actionMismatch: false,
        isConfigIllegal: hasIllegalWildcard(client),
        isDegraded: clientRead.isDegraded,
    }
}

/**
 * 校验 B 类会话请求，返回会话与客户端。
 * 校验顺序与文档 5.2.3 一致：Bearer 格式 → 会话命中 → 未过期 → 客户端有效 → 动作 → 账号。
 */
export async function verifySessionRequest(input: SessionRequestInput): Promise<AuthContext> {
    const { sessionToken, action, account } = input
    if (sessionToken.length === 0) {
        throw authInvalid(MSG.auth.sessionTokenMissing)
    }
    const sessionId = sha256Hex(sessionToken)
    const rawSession = await getDoc(COLLECTIONS.sessions, sessionId)
    if (rawSession === null) {
        throw authInvalid(MSG.auth.sessionInvalid)
    }
    const sessionClientId = rawSession['clientId']
    const sessionStatus = rawSession['status']
    const sessionExpiresAt = rawSession['expiresAt']
    if (typeof sessionClientId !== 'string' || typeof sessionExpiresAt !== 'number') {
        throw authInvalid(MSG.auth.sessionIncomplete)
    }
    if (sessionStatus !== 'active') {
        throw authInvalid(MSG.auth.sessionRevoked)
    }
    if (sessionExpiresAt <= Date.now()) {
        throw authInvalid(MSG.auth.sessionExpired)
    }

    const clientRead = await getClient(sessionClientId)
    if (clientRead.record === null) {
        throw authInvalid(MSG.auth.deviceMissing)
    }
    const client = clientRead.record
    if (client.status !== 'active') {
        throw authForbidden(MSG.auth.deviceDisabled)
    }
    if (action !== null && !isActionAllowed(client.actions, action)) {
        throw authForbidden(MSG.auth.actionForbidden(action))
    }
    if (account !== null && !client.accounts.includes(account)) {
        throw authForbidden(MSG.auth.accountForbidden(account))
    }

    const deviceId = rawSession['deviceId']
    const refreshHash = rawSession['refreshHash']
    const refreshExpiresAt = rawSession['refreshExpiresAt']
    const lastSeenAt = rawSession['lastSeenAt']
    const ua = rawSession['ua']
    const createdAt = rawSession['createdAt']
    const storedLastSeenAt = typeof lastSeenAt === 'number' ? lastSeenAt : 0
    // 活跃度不是关键路径：按分钟节流、失败静默，不等待写库，避免增加鉴权延迟
    void touchSession(sessionId, storedLastSeenAt)
    const bodyDigest = ''
    return {
        kind: 'session',
        client,
        session: {
            _id: sessionId,
            clientId: sessionClientId,
            deviceId: typeof deviceId === 'string' ? deviceId : '',
            status: 'active',
            refreshHash: typeof refreshHash === 'string' ? refreshHash : '',
            expiresAt: sessionExpiresAt,
            refreshExpiresAt: typeof refreshExpiresAt === 'number' ? refreshExpiresAt : sessionExpiresAt,
            lastSeenAt: storedLastSeenAt,
            ua: typeof ua === 'string' ? ua : '',
            createdAt: typeof createdAt === 'number' ? createdAt : 0,
        },
        bodyDigest,
        actionMismatch: false,
        isConfigIllegal: hasIllegalWildcard(client),
        isDegraded: clientRead.isDegraded,
    }
}

/** 把客户端会话令牌换算成主键摘要，供续期与登出定位 */
export function toSessionId(sessionToken: string): string {
    return sha256Hex(sessionToken)
}
