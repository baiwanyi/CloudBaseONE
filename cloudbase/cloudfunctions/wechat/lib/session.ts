/**
 * 会话生命周期：配对码换设备凭据、会话签发与续期轮换、refresh 重用检测、设备级吊销与设备列表。
 * 复用约定：令牌只以 sha256 摘要落库，库里没有任何可直接使用的明文；配对码与刷新令牌都靠
 * CAS（`updateWhere` 的受影响条数）保证「一次一用」；活跃时间更新的失败降级统一走
 * cloudbase/middleware 的副作用安全执行工具。
 * 关键约束：refresh 轮换后旧值立即作废；旧 refreshToken 再次出现即视为泄露，吊销该设备全部会话
 * （网络重试与窃取无法区分，一律按最坏情况处理），客户端因此不得对续期请求自动重试；
 * 设备停用必须同步失效档案缓存，不能等 60 秒 TTL 自然过期。
 */
import { getPrimaryMasterKey } from './config'
import {
    COLLECTIONS,
    MAX_SESSIONS_PER_DEVICE,
    PAIRING_TTL_MS,
    REFRESH_TTL_SECONDS,
    SESSION_TTL_SECONDS,
    TOUCH_INTERVAL_MS,
} from './constants'
import { createToken, encryptSecret, randomHex, sha256Hex } from './crypto'
import { ProxyError, authInvalid, badRequest } from './errors'
import { MSG } from './messages'
import { getDoc, invalidateClientCache, queryDocs, setDoc, updateDoc, updateWhere } from './store'
import type { DeviceDescriptor, PairingResult, SessionGrant, SessionRecord } from '../types'
import { runSideEffectSafely } from '../../../middleware'

/**
 * 配对：用一次性配对码换设备凭据。
 * 配对码不落明文（只存 sha256），CAS 标记 used 保证并发使用同一码只有一个成功。
 */
export async function pairDevice(pairingCode: string, deviceName: string): Promise<PairingResult> {
    const normalizedCode = pairingCode.trim()
    if (normalizedCode.length !== 8) {
        throw badRequest(MSG.session.pairingLength)
    }
    if (deviceName.trim().length === 0 || deviceName.length > 40) {
        throw badRequest(MSG.session.deviceNameInvalid)
    }
    const pairingId = sha256Hex(normalizedCode)
    const pairing = await getDoc(COLLECTIONS.pairings, pairingId)
    if (pairing === null) {
        throw authInvalid(MSG.session.pairingInvalid)
    }
    const expiresAt = pairing['expiresAt']
    if (typeof expiresAt !== 'number' || expiresAt <= Date.now()) {
        throw authInvalid(MSG.session.pairingExpired)
    }

    const clientId = `dev-${randomHex(3)}`
    const clientSecret = createToken()
    const group = typeof pairing['group'] === 'string' ? pairing['group'] : 'home'
    const isClaimed = await updateWhere(
        COLLECTIONS.pairings,
        { _id: pairingId, used: false },
        { used: true, usedByClientId: clientId },
    )
    if (isClaimed !== 1) {
        throw authInvalid(MSG.session.pairingUsed)
    }

    const now = Date.now()
    await setDoc(COLLECTIONS.clients, clientId, {
        deviceId: `device-${randomHex(6)}`,
        group,
        role: 'member',
        deviceName: deviceName.trim(),
        status: 'active',
        secretCipher: encryptSecret(clientSecret, getPrimaryMasterKey()),
        secretCipherNext: null,
        actions: [
            'menu.*',
            'draft.*',
            'freepublish.*',
            'material.*',
            'datacube.*',
            'comment.*',
            'user.*',
            'tag.*',
            'qrcode.*',
            'showqrcode',
        ],
        accounts: await listActiveAccountAliases(group),
        qps: 5,
        burst: 10,
        dailyQuota: { read: 5000, write: 300, upload: 100, publish: 5 },
        failedAttempts: 0,
        createdAt: now,
        lastSeenAt: null,
    })

    return { clientId, clientSecret, accountHints: await listActiveAccountAliases(group) }
}

/** 列出可用的账号 AppID（别名即 AppID）：作为配对返回的提示，客户端据此判断云端是否已登记账号 */
async function listActiveAccountAliases(group: string): Promise<readonly string[]> {
    const rows = await queryDocs(COLLECTIONS.accounts, { status: 'active' }, { limit: 50 })
    const aliases: string[] = []
    for (const row of rows) {
        const id = row['_id']
        const rowGroup = row['group']
        if (typeof id !== 'string') {
            continue
        }
        if (typeof rowGroup === 'string' && rowGroup !== group) {
            continue
        }
        aliases.push(id)
    }
    return aliases
}

/** 生成一条会话记录所需的主键与摘要 */
function buildSessionDocs(
    clientId: string,
    deviceId: string,
    ua: string,
): { session: SessionRecord; grant: SessionGrant } {
    const sessionToken = createToken()
    const refreshToken = createToken()
    const now = Date.now()
    const session: SessionRecord = {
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

/** 写入会话记录（主键为 sessionToken 摘要） */
async function writeSession(session: SessionRecord): Promise<void> {
    await setDoc(COLLECTIONS.sessions, session._id, {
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

/**
 * 建立会话：同设备最多 3 个并存会话，超出按 lastSeenAt 淘汰最旧。
 * 只淘汰会话，不影响其它设备。
 */
export async function createSession(clientId: string, deviceId: string, ua: string): Promise<SessionGrant> {
    const existing = await queryDocs(
        COLLECTIONS.sessions,
        { clientId, status: 'active' },
        { limit: MAX_SESSIONS_PER_DEVICE + 5, orderByField: 'lastSeenAt', orderDirection: 'asc' },
    )
    const overflows = existing.length - MAX_SESSIONS_PER_DEVICE + 1
    if (overflows > 0) {
        for (const row of existing.slice(0, overflows)) {
            const id = row['_id']
            if (typeof id === 'string') {
                await updateDoc(COLLECTIONS.sessions, id, { status: 'revoked' })
            }
        }
    }
    const { session, grant } = buildSessionDocs(clientId, deviceId, ua)
    await writeSession(session)
    await touchClient(clientId)
    return grant
}

/** 更新客户端的最后活跃时间（失败不影响主流程） */
async function touchClient(clientId: string): Promise<void> {
    await runSideEffectSafely(MSG.session.touchClient, async () => {
        await updateDoc(COLLECTIONS.clients, clientId, { lastSeenAt: Date.now() })
    })
}

/**
 * 续期：校验 refreshToken 摘要 → 轮换 → 旧会话立即作废。
 * 命中已吊销的记录说明该刷新令牌被用了第二次，按泄露处理：吊销该设备全部会话。
 */
export async function refreshSession(refreshToken: string, ua: string): Promise<SessionGrant> {
    const refreshHash = sha256Hex(refreshToken)
    const rows = await queryDocs(COLLECTIONS.sessions, { refreshHash }, { limit: 1, orderByField: 'createdAt', orderDirection: 'desc' })
    const record = rows[0]
    if (record === undefined) {
        throw authInvalid(MSG.session.refreshInvalid)
    }
    const sessionId = record['_id']
    const clientId = record['clientId']
    const deviceId = record['deviceId']
    const status = record['status']
    const refreshExpiresAt = record['refreshExpiresAt']
    if (typeof sessionId !== 'string' || typeof clientId !== 'string' || typeof deviceId !== 'string') {
        throw authInvalid(MSG.session.refreshIncomplete)
    }
    if (status === 'revoked') {
        await revokeAllSessions(clientId)
        throw new ProxyError({
            code: 'AUTH_REVOKED',
            message: MSG.session.refreshReused,
            kind: 'auth',
        })
    }
    if (typeof refreshExpiresAt !== 'number' || refreshExpiresAt <= Date.now()) {
        throw authInvalid(MSG.session.refreshExpired)
    }

    const isRotated = await updateWhere(
        COLLECTIONS.sessions,
        { _id: sessionId, status: 'active' },
        { status: 'revoked' },
    )
    if (isRotated !== 1) {
        await revokeAllSessions(clientId)
        throw new ProxyError({
            code: 'AUTH_REVOKED',
            message: MSG.session.refreshConcurrent,
            kind: 'auth',
        })
    }

    const { session, grant } = buildSessionDocs(clientId, deviceId, ua)
    await writeSession(session)
    await touchClient(clientId)
    return grant
}

/** 吊销单个会话：只影响本次登录，不动其它窗口与其它设备 */
export async function revokeSession(sessionId: string): Promise<void> {
    await updateDoc(COLLECTIONS.sessions, sessionId, { status: 'revoked' })
}

/** 吊销某设备的全部会话 */
export async function revokeAllSessions(clientId: string): Promise<void> {
    const rows = await queryDocs(COLLECTIONS.sessions, { clientId, status: 'active' }, { limit: 50 })
    for (const row of rows) {
        const id = row['_id']
        if (typeof id === 'string') {
            await updateDoc(COLLECTIONS.sessions, id, { status: 'revoked' })
        }
    }
}

/** 停用设备并吊销其全部会话：设备丢失或电脑转手时的处置 */
export async function disableClient(clientId: string): Promise<void> {
    await updateDoc(COLLECTIONS.clients, clientId, { status: 'disabled' })
    // 先失效档案缓存，再吊销会话：即使吊销中途失败，也不会留下 60 秒仍被判为 active 的窗口
    invalidateClientCache(clientId)
    await revokeAllSessions(clientId)
}

/** lastSeenAt 更新：按分钟节流，失败静默（活跃度不是关键路径） */
export async function touchSession(sessionId: string, lastSeenAt: number): Promise<void> {
    if (Date.now() - lastSeenAt < TOUCH_INTERVAL_MS) {
        return
    }
    await runSideEffectSafely(MSG.session.touchSession, async () => {
        await updateDoc(COLLECTIONS.sessions, sessionId, { lastSeenAt: Date.now() })
    })
}

/**
 * 列出本组设备：按 lastSeenAt 倒序，用 limit + cursor 分页。
 * 家庭场景设备数极少，这里一次取回后在内存里按游标切片，避免为平台自有数据引入比较运算查询。
 */
export async function listDevices(
    group: string,
    limit: number,
    cursor: number | null,
): Promise<readonly DeviceDescriptor[]> {
    const rows = await queryDocs(
        COLLECTIONS.clients,
        { group },
        { limit: 200, orderByField: 'lastSeenAt', orderDirection: 'desc' },
    )
    const descriptors: DeviceDescriptor[] = []
    for (const row of rows) {
        const id = row['_id']
        if (typeof id !== 'string') {
            continue
        }
        const lastSeenAt = row['lastSeenAt']
        const numericLastSeen = typeof lastSeenAt === 'number' ? lastSeenAt : null
        if (cursor !== null && numericLastSeen !== null && numericLastSeen >= cursor) {
            continue
        }
        const deviceName = row['deviceName']
        const status = row['status']
        descriptors.push({
            clientId: id,
            deviceName: typeof deviceName === 'string' ? deviceName : id,
            status: typeof status === 'string' ? status : 'unknown',
            lastSeenAt: numericLastSeen,
            activeSessions: await countActiveSessions(id),
        })
        if (descriptors.length >= limit) {
            break
        }
    }
    return descriptors
}

/** 统计某设备的在线会话数 */
async function countActiveSessions(clientId: string): Promise<number> {
    const rows = await queryDocs(COLLECTIONS.sessions, { clientId, status: 'active' }, { limit: 20 })
    return rows.length
}

/** 生成并写入一次性配对码，返回明文码（只显示一次，不落日志） */
export async function issuePairingCode(group: string): Promise<{ code: string; expiresAt: number }> {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    const bytes = Buffer.from(randomHex(8), 'hex')
    let code = ''
    for (const byte of bytes) {
        code += alphabet.charAt(byte % alphabet.length)
    }
    const now = Date.now()
    const expiresAt = now + PAIRING_TTL_MS
    await setDoc(COLLECTIONS.pairings, sha256Hex(code), {
        group,
        used: false,
        usedByClientId: null,
        expiresAt,
        createdAt: now,
        expireAt: expiresAt,
    })
    return { code, expiresAt }
}

/** 读取会话记录，供设备列表与审计使用 */
export async function readSession(sessionId: string): Promise<Record<string, unknown> | null> {
    return getDoc(COLLECTIONS.sessions, sessionId)
}
