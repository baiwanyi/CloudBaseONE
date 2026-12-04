/**
 * 设备会话生命周期：建立、轮换、吊销、活跃会话分页与活跃时间更新。
 * 复用约定：数据库能力由 DeviceAuthStore 注入；令牌摘要落库与「轮换即作废旧会话」的不变量在此收口，
 * 供生命周期服务与验签层共同委托，不读取环境变量、不引用任何云函数。
 * 关键约束：旧 refreshToken 重用一律按泄露处理并吊销该设备全部会话，但轮换后宽限期内的
 * 重复提交视为「客户端未收到响应」的安全重试，且通过原子占位保证宽限期内只能重试一次；
 * 并发刷新竞争时区分「宽限期内重试」与「超窗泄露」，前者只撤销自己刚写的会话并要求重试，
 * 不误伤设备其它会话；先写新会话再撤销旧会话，避免中途失败把用户强制登出；活跃会话分页上限 20 页。
 */
import { MAX_SESSIONS_PER_DEVICE, REFRESH_GRACE_MS, REFRESH_TTL_SECONDS, SESSION_TTL_SECONDS, TOUCH_INTERVAL_MS } from './constants'
import { createToken, sha256Hex } from './crypto'
import { DeviceAuthError, authInvalid } from './errors'
import { LIFECYCLE_MESSAGES } from './messages'
import type { DeviceAuthCollections, DeviceAuthStore, SessionGrant } from './types'
import { runSideEffectSafely } from '../../runtime/src/middleware'

/** 会话管理能力：签名与生命周期服务共同委托的会话簇 */
export interface SessionManager {
    readonly createSession: (clientId: string, deviceId: string, ua: string) => Promise<SessionGrant>
    readonly refreshSession: (refreshToken: string, ua: string) => Promise<SessionGrant>
    readonly revokeSession: (sessionId: string) => Promise<void>
    readonly revokeAllSessions: (clientId: string) => Promise<void>
    readonly touchSession: (sessionId: string, lastSeenAt: number) => Promise<void>
    readonly listActiveSessions: (clientId: string, direction: 'asc' | 'desc') => Promise<Record<string, unknown>[]>
}

/** 创建会话管理服务 */
export function createSessionManager(collections: DeviceAuthCollections, store: DeviceAuthStore): SessionManager {
    function buildSessionDocs(clientId: string, deviceId: string, ua: string): { session: Record<string, unknown>; grant: SessionGrant } {
        const sessionToken = createToken()
        const refreshToken = createToken()
        const now = Date.now()
        const session = {
            _id: sha256Hex(sessionToken),
            clientId,
            deviceId,
            status: 'active',
            refreshHash: sha256Hex(refreshToken),
            expiresAt: now + SESSION_TTL_SECONDS * 1000,
            refreshExpiresAt: now + REFRESH_TTL_SECONDS * 1000,
            lastSeenAt: now,
            ua,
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

    async function writeSession(session: Record<string, unknown>): Promise<void> {
        await store.setDoc(collections.sessions, session['_id'] as string, {
            clientId: session['clientId'],
            deviceId: session['deviceId'],
            status: session['status'],
            refreshHash: session['refreshHash'],
            expiresAt: session['expiresAt'],
            refreshExpiresAt: session['refreshExpiresAt'],
            lastSeenAt: session['lastSeenAt'],
            ua: session['ua'],
            createdAt: session['createdAt'],
            expireAt: Math.max(session['expiresAt'] as number, session['refreshExpiresAt'] as number),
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
        for (let skip = 0; skip < 2000; skip += 100) {
            const page = await store.queryDocs(
                collections.sessions,
                { clientId, status: 'active' },
                { limit: 100, skip, orderByField: 'lastSeenAt', orderDirection: direction },
            )
            rows.push(...page)
            if (page.length < 100) return rows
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

    async function refreshSession(refreshToken: string, ua: string): Promise<SessionGrant> {
        const refreshHash = sha256Hex(refreshToken)
        const rows = await store.queryDocs(
            collections.sessions,
            { refreshHash },
            { limit: 1, orderByField: 'createdAt', orderDirection: 'desc' },
        )
        const record = rows[0]
        if (record === undefined) throw authInvalid(LIFECYCLE_MESSAGES.refreshInvalid)
        const sessionId = record['_id']
        const clientId = record['clientId']
        const deviceId = record['deviceId']
        const status = record['status']
        const refreshExpiresAt = record['refreshExpiresAt']
        if (typeof sessionId !== 'string' || typeof clientId !== 'string' || typeof deviceId !== 'string') {
            throw authInvalid(LIFECYCLE_MESSAGES.refreshIncomplete)
        }
        if (status === 'revoked') {
            // 宽限期内重复提交：客户端多半没收到上一次响应，按安全重试处理而不是吊销全部会话。
            // 用条件更新原子占用重试名额：同一旧 token 只能换取一次新会话，第二次即按泄露处理。
            const now = Date.now()
            const rotatedAt = record['rotatedAt']
            const isGracePeriod = typeof rotatedAt === 'number' && now >= rotatedAt && now - rotatedAt < REFRESH_GRACE_MS
            const hasRefreshExpired = typeof refreshExpiresAt !== 'number' || refreshExpiresAt <= now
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
                    await enforceSessionLimit(clientId)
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
        if (typeof refreshExpiresAt !== 'number' || refreshExpiresAt <= Date.now()) {
            throw authInvalid(LIFECYCLE_MESSAGES.refreshExpired)
        }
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
            await store.updateDoc(collections.sessions, String(session['_id']), {
                status: 'revoked',
                expireAt: Date.now() + REFRESH_GRACE_MS,
            })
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
        revokeSession,
        revokeAllSessions,
        touchSession,
        listActiveSessions,
    }
}
