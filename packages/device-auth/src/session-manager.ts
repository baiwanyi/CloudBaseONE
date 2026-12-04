/**
 * 设备会话生命周期：建立、轮换、吊销、活跃会话分页与活跃时间更新。
 * 复用约定：数据库能力由 DeviceAuthStore 注入；令牌摘要落库与「轮换即作废旧会话」在此收口。
 * 关键约束：旧 token 重用按泄露吊销全部会话，宽限期内的安全重试只占一次名额；
 * 并发竞争区分「宽限期重试」与「超窗泄露」；先写新会话再撤旧会话避免强制登出；
 * 宽限期重试不复核会话上限，防止撤销首次刷新已返回的会话；活跃会话分页上限 20 页。
 */
import { MAX_SESSIONS_PER_DEVICE, REFRESH_GRACE_MS, REFRESH_TTL_SECONDS, SESSION_TTL_SECONDS, TOUCH_INTERVAL_MS } from './constants'
import { createToken, sha256Hex } from './crypto'
import { DeviceAuthError, authForbidden, authInvalid } from './errors'
import { LIFECYCLE_MESSAGES } from './messages'
import type { DeviceAuthCollections, DeviceAuthStore, SessionGrant } from './types'
import { runSideEffectSafely, sanitizeText } from '../../runtime/src/middleware'

/** 活跃会话分页参数：与「上限 20 页」的边界约定同源 */
const SESSION_PAGE_SIZE = 100
const MAX_SESSION_PAGES = 20

/** 新建会话的落库文档：字段由 buildSessionDocs 完整构造，不依赖断言 */
interface SessionDoc {
    readonly _id: string
    readonly clientId: string
    readonly deviceId: string
    readonly status: 'active'
    readonly refreshHash: string
    readonly expiresAt: number
    readonly refreshExpiresAt: number
    readonly lastSeenAt: number
    readonly ua: string
    readonly createdAt: number
}

/** 刷新所需的会话上下文：从原始文档收窄，缺失字段沿用原判错口径 */
interface RefreshedSession {
    readonly sessionId: string
    readonly clientId: string
    readonly deviceId: string
    readonly status: 'active' | 'revoked'
    readonly refreshExpiresAt: number
    readonly rotatedAt: number | null
}

/** 把会话原始文档收窄为刷新上下文；关键字段缺失按不完整处理 */
function parseRefreshRecord(raw: Record<string, unknown>): RefreshedSession {
    const sessionId = raw['_id']
    const clientId = raw['clientId']
    const deviceId = raw['deviceId']
    const status = raw['status']
    const refreshExpiresAt = raw['refreshExpiresAt']
    const rotatedAt = raw['rotatedAt']
    if (typeof sessionId !== 'string' || typeof clientId !== 'string' || typeof deviceId !== 'string') {
        throw authInvalid(LIFECYCLE_MESSAGES.refreshIncomplete)
    }
    return {
        sessionId,
        clientId,
        deviceId,
        status: status === 'revoked' ? 'revoked' : 'active',
        refreshExpiresAt: typeof refreshExpiresAt === 'number' && Number.isFinite(refreshExpiresAt) ? refreshExpiresAt : 0,
        rotatedAt: typeof rotatedAt === 'number' && Number.isFinite(rotatedAt) ? rotatedAt : null,
    }
}

/** 会话管理能力：签名与生命周期服务共同委托的会话簇 */
export interface SessionManager {
    readonly createSession: (clientId: string, deviceId: string, ua: string) => Promise<SessionGrant>
    readonly refreshSession: (refreshToken: string, ua: string) => Promise<SessionGrant>
    readonly refreshSessionForClient: (expectedClientId: string, refreshToken: string, ua: string) => Promise<SessionGrant>
    readonly revokeSession: (sessionId: string) => Promise<void>
    readonly revokeAllSessions: (clientId: string) => Promise<void>
    readonly touchSession: (sessionId: string, lastSeenAt: number) => Promise<void>
    readonly listActiveSessions: (clientId: string, direction: 'asc' | 'desc') => Promise<Record<string, unknown>[]>
}

/** 创建会话管理服务 */
export function createSessionManager(collections: DeviceAuthCollections, store: DeviceAuthStore): SessionManager {
    function buildSessionDocs(clientId: string, deviceId: string, ua: string): { session: SessionDoc; grant: SessionGrant } {
        const sessionToken = createToken()
        const refreshToken = createToken()
        const now = Date.now()
        const normalizedUa = sanitizeText(ua)
        const session: SessionDoc = {
            _id: sha256Hex(sessionToken),
            clientId,
            deviceId,
            status: 'active',
            refreshHash: sha256Hex(refreshToken),
            expiresAt: now + SESSION_TTL_SECONDS * 1000,
            refreshExpiresAt: now + REFRESH_TTL_SECONDS * 1000,
            lastSeenAt: now,
            ua: normalizedUa,
            createdAt: now,
        }
        return {
            session,
            grant: {
                sessionToken,
                sessionExpiresIn: SESSION_TTL_SECONDS,
                refreshToken,
                refreshExpiresIn: REFRESH_TTL_SECONDS,
            },
        }
    }

    async function writeSession(session: SessionDoc): Promise<void> {
        await store.setDoc(collections.sessions, session._id, {
            clientId: session.clientId,
            deviceId: session.deviceId,
            status: session.status,
            refreshHash: session.refreshHash,
            expiresAt: session.expiresAt,
            refreshExpiresAt: session.refreshExpiresAt,
            lastSeenAt: session.lastSeenAt,
            ua: session.ua,
            createdAt: session.createdAt,
            expireAt: Math.max(session.expiresAt, session.refreshExpiresAt),
        })
    }

    async function touchClient(clientId: string): Promise<void> {
        await runSideEffectSafely(LIFECYCLE_MESSAGES.touchClient, async () => {
            await store.updateDoc(collections.clients, clientId, { lastSeenAt: Date.now() })
        })
    }

    async function revokeAllSessions(clientId: string): Promise<void> {
        const now = Date.now()
        await store.updateWhere(
            collections.sessions,
            { clientId, status: 'active' },
            // 吊销会话无需保留 30 天，缩短到宽限期即可由 TTL 清理
            { status: 'revoked', expireAt: now + REFRESH_GRACE_MS },
        )
    }

    /** 分页读取设备全部活跃会话，避免固定 limit 漏算历史残留 */
    async function listActiveSessions(clientId: string, direction: 'asc' | 'desc'): Promise<Record<string, unknown>[]> {
        const rows: Record<string, unknown>[] = []
        for (let page = 0; page < MAX_SESSION_PAGES; page += 1) {
            const rowsOnPage = await store.queryDocs(
                collections.sessions,
                { clientId, status: 'active' },
                { limit: SESSION_PAGE_SIZE, skip: page * SESSION_PAGE_SIZE, orderByField: 'lastSeenAt', orderDirection: direction },
            )
            rows.push(...rowsOnPage)
            if (rowsOnPage.length < SESSION_PAGE_SIZE) return rows
        }
        throw new DeviceAuthError({ code: 'INTERNAL_ERROR', message: '活跃会话数超出分页上限', kind: 'internal' })
    }

    /** 写入后按最旧优先原子撤销超额活跃会话，供建立与轮换共用 */
    async function enforceSessionLimit(clientId: string): Promise<void> {
        const after = await listActiveSessions(clientId, 'asc')
        const extra = after.length - MAX_SESSIONS_PER_DEVICE
        if (extra <= 0) return
        for (const row of after.slice(0, extra)) {
            const id = row['_id']
            if (typeof id === 'string') {
                await store.updateWhere(
                    collections.sessions,
                    { _id: id, status: 'active' },
                    { status: 'revoked', expireAt: Date.now() + REFRESH_GRACE_MS },
                )
            }
        }
    }

    async function createSession(clientId: string, deviceId: string, ua: string): Promise<SessionGrant> {
        const { session, grant } = buildSessionDocs(clientId, deviceId, ua)
        await writeSession(session)
        await enforceSessionLimit(clientId)
        await touchClient(clientId)
        return grant
    }

    /** 校验设备仍可用：refresh 是写操作，必须直读最新档案，不能用 60 秒缓存 */
    async function assertClientActive(clientId: string): Promise<void> {
        const raw = await store.getDoc(collections.clients, clientId)
        const status = raw?.['status']
        if (raw === null || status !== 'active') {
            throw new DeviceAuthError({ code: 'AUTH_REVOKED', message: LIFECYCLE_MESSAGES.deviceDisabled, kind: 'auth' })
        }
    }

    /** 已撤销会话：宽限期内的安全重试或按泄露吊销全部 */
    async function handleRevokedRefresh(refreshed: RefreshedSession, ua: string): Promise<SessionGrant> {
        const { sessionId, clientId, deviceId, refreshExpiresAt, rotatedAt } = refreshed
        const now = Date.now()
        const isGracePeriod = rotatedAt !== null && now >= rotatedAt && now - rotatedAt < REFRESH_GRACE_MS
        const hasRefreshExpired = refreshExpiresAt <= now
        if (isGracePeriod && !hasRefreshExpired) {
            // 先确认设备仍可用再消耗重试名额，避免停用设备占用合法重试机会
            await assertClientActive(clientId)
            const claimed = await store.updateWhere(
                collections.sessions,
                { _id: sessionId, status: 'revoked', graceConsumedAt: null },
                { graceConsumedAt: now },
            )
            if (claimed === 1) {
                const retried = buildSessionDocs(clientId, deviceId, ua)
                await writeSession(retried.session)
                // 不复核会话上限：按最旧优先撤销会误伤首次刷新已返回给客户端的会话
                await touchClient(clientId)
                return retried.grant
            }
            // 名额已被并发请求占用：回读确认刚被消费，按安全重试要求客户端重发，
            // 绝不吊销该设备其它会话（与首行约定一致）
            const latest = await store.getDoc(collections.sessions, sessionId)
            const consumedAt = latest?.['graceConsumedAt']
            if (latest !== null && typeof consumedAt === 'number' && now - consumedAt < REFRESH_GRACE_MS) {
                throw new DeviceAuthError({ code: 'AUTH_INVALID', message: LIFECYCLE_MESSAGES.refreshRetry, kind: 'auth', retryable: true })
            }
        }
        await revokeAllSessions(clientId)
        throw new DeviceAuthError({ code: 'AUTH_REVOKED', message: LIFECYCLE_MESSAGES.refreshReused, kind: 'auth' })
    }

    /** 活跃会话轮换：先写新会话再撤销旧会话，竞争失败时按宽限期判定 */
    async function rotateActiveSession(refreshed: RefreshedSession, ua: string): Promise<SessionGrant> {
        const { sessionId, clientId, deviceId, refreshExpiresAt } = refreshed
        if (refreshExpiresAt <= Date.now()) throw authInvalid(LIFECYCLE_MESSAGES.refreshExpired)
        await assertClientActive(clientId)
        // 先写新会话再撤销旧会话：中途失败时用户仍持有可用会话，而不是被强制登出
        const { session, grant } = buildSessionDocs(clientId, deviceId, ua)
        await writeSession(session)
        const rotatedAt = Date.now()
        const isRotated = await store.updateWhere(
            collections.sessions,
            { _id: sessionId, status: 'active' },
            // 撤销后的旧会话只需保留到宽限期结束，到期即可被 TTL 清理；graceConsumedAt 显式置空，
            // 供宽限期重试的条件占位使用（缺失字段在部分查询语义下不等于 null）
            { status: 'revoked', rotatedAt, graceConsumedAt: null, expireAt: rotatedAt + REFRESH_GRACE_MS },
        )
        if (isRotated !== 1) {
            // 竞争失败：先撤销刚写入的新会话，避免留下无人认领的孤儿会话
            await runSideEffectSafely('撤销孤儿会话', async () => {
                await store.updateDoc(collections.sessions, session._id, {
                    status: 'revoked',
                    expireAt: Date.now() + REFRESH_GRACE_MS,
                })
            }, true)
            // 回读旧会话：若已被对方推进到宽限期，说明是并发重试而非泄露，只要求客户端重试
            const latest = await store.getDoc(collections.sessions, sessionId)
            const latestRotatedAt = latest?.['rotatedAt']
            if (
                latest !== null &&
                latest['status'] === 'revoked' &&
                typeof latestRotatedAt === 'number' &&
                Date.now() - latestRotatedAt < REFRESH_GRACE_MS
            ) {
                throw new DeviceAuthError({ code: 'AUTH_INVALID', message: LIFECYCLE_MESSAGES.refreshRetry, kind: 'auth', retryable: true })
            }
            await revokeAllSessions(clientId)
            throw new DeviceAuthError({ code: 'AUTH_REVOKED', message: LIFECYCLE_MESSAGES.refreshConcurrent, kind: 'auth' })
        }
        await enforceSessionLimit(clientId)
        await touchClient(clientId)
        return grant
    }

    async function refreshRecorded(refreshToken: string): Promise<RefreshedSession> {
        const refreshHash = sha256Hex(refreshToken)
        const rows = await store.queryDocs(
            collections.sessions,
            { refreshHash },
            { limit: 1, orderByField: 'createdAt', orderDirection: 'desc' },
        )
        const record = rows[0]
        if (record === undefined) throw authInvalid(LIFECYCLE_MESSAGES.refreshInvalid)
        return parseRefreshRecord(record)
    }

    async function refreshSession(refreshToken: string, ua: string): Promise<SessionGrant> {
        const refreshed = await refreshRecorded(refreshToken)
        return refreshed.status === 'revoked'
            ? handleRevokedRefresh(refreshed, ua)
            : rotateActiveSession(refreshed, ua)
    }

    async function refreshSessionForClient(expectedClientId: string, refreshToken: string, ua: string): Promise<SessionGrant> {
        const refreshed = await refreshRecorded(refreshToken)
        if (refreshed.clientId !== expectedClientId) {
            throw authForbidden(LIFECYCLE_MESSAGES.refreshOwnerMismatch)
        }
        return refreshed.status === 'revoked'
            ? handleRevokedRefresh(refreshed, ua)
            : rotateActiveSession(refreshed, ua)
    }

    async function revokeSession(sessionId: string): Promise<void> {
        await store.updateDoc(collections.sessions, sessionId, {
            status: 'revoked',
            expireAt: Date.now() + REFRESH_GRACE_MS,
        })
    }

    async function touchSession(sessionId: string, lastSeenAt: number): Promise<void> {
        if (sessionId.length === 0) return
        if (Date.now() - lastSeenAt < TOUCH_INTERVAL_MS) return
        await runSideEffectSafely(LIFECYCLE_MESSAGES.touchSession, async () => {
            await store.updateDoc(collections.sessions, sessionId, { lastSeenAt: Date.now() })
        })
    }

    return {
        createSession,
        refreshSession,
        refreshSessionForClient,
        revokeSession,
        revokeAllSessions,
        touchSession,
        listActiveSessions,
    }
}
