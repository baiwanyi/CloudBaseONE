/**
 * 设备鉴权生命周期服务：配对码占用、设备凭据签发、会话建立与轮换、设备吊销与列表。
 * 复用约定：数据库能力由调用方注入的 DeviceAuthStore 提供，配置由 DeviceAuthConfig 提供，
 * 本域不读取环境变量、不引用任何云函数模块，也不关心具体业务动作。
 * 关键约束：配对码与刷新令牌只以摘要落库；refresh 轮换后立即作废旧会话；旧刷新令牌重用
 * 一律按泄露处理，吊销该设备全部会话。
 */
import { DEFAULT_DAILY_QUOTA, DEFAULT_DEVICE_ACTIONS, DEVICE_NAME_MAX_LENGTH, PAIRING_TTL_MS } from './constants'
import { createToken, decryptSecret, encryptSecret, randomHex, sha256Hex } from './crypto'
import { authInvalid, badRequest, internalError } from './errors'
import { LIFECYCLE_MESSAGES } from './messages'
import { createSessionManager } from './session-manager'
import type { ClientRecord, DeviceAuthConfig, DeviceAuthStore, DeviceDescriptor, PairingResult, SessionGrant } from './types'
import { sanitizeText } from '../../runtime/src/middleware'

/** 设备鉴权生命周期接口 */
export interface DeviceAuthLifecycle {
    readonly issuePairingCode: (group: string) => Promise<{ code: string; expiresAt: number }>
    readonly pairDevice: (pairingCode: string, deviceName: string) => Promise<PairingResult>
    readonly createSession: (clientId: string, deviceId: string, ua: string) => Promise<SessionGrant>
    readonly refreshSession: (refreshToken: string, ua: string) => Promise<SessionGrant>
    readonly refreshSessionForClient: (expectedClientId: string, refreshToken: string, ua: string) => Promise<SessionGrant>
    readonly revokeSession: (sessionId: string) => Promise<void>
    readonly revokeAllSessions: (clientId: string) => Promise<void>
    readonly disableClient: (clientId: string) => Promise<void>
    /** 读取单个设备档案：供归属校验使用，走调用方注入的档案缓存 */
    readonly readClient: (clientId: string) => Promise<ClientRecord | null>
    /** 把已就绪的下一槽凭据提升为当前槽，供主密钥轮换完成后收口 */
    readonly promoteNextSecret: (clientId: string) => Promise<boolean>
    readonly touchSession: (sessionId: string, lastSeenAt: number) => Promise<void>
    readonly listDevices: (group: string, limit: number, cursor: number | null) => Promise<readonly DeviceDescriptor[]>
    readonly ensureActions: (clientId: string, actions: readonly string[]) => Promise<boolean>
}

/** 创建与具体存储实现解耦的设备生命周期服务 */
export function createDeviceAuthLifecycle(config: DeviceAuthConfig, store: DeviceAuthStore): DeviceAuthLifecycle {
    async function listAccountHints(group: string): Promise<readonly string[]> {
        if (config.listAccountHints === undefined) return []
        return config.listAccountHints(group)
    }

    /** 以 clientId CAS 插入设备：冲突时换 ID 并同步配对记录，三次失败则回滚占位 */
    async function claimClientId(
        clientDoc: Record<string, unknown>,
        pairingId: string,
        initialClientId: string,
    ): Promise<string> {
        let clientId = initialClientId
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const isCreated = await store.insertDoc(config.collections.clients, clientId, clientDoc)
            if (isCreated) return clientId
            const nextClientId = `dev-${randomHex(3)}`
            const isRebound = await store.updateWhere(
                config.collections.pairings,
                { _id: pairingId, usedByClientId: clientId },
                { usedByClientId: nextClientId },
            )
            if (isRebound !== 1) throw internalError(LIFECYCLE_MESSAGES.clientIdConflict)
            clientId = nextClientId
        }
        await store.updateWhere(
            config.collections.pairings,
            { _id: pairingId, usedByClientId: clientId },
            { used: false, usedByClientId: null },
        )
        throw internalError(LIFECYCLE_MESSAGES.clientIdConflict)
    }

    const sessions = createSessionManager(config.collections, store)

    return {
        async issuePairingCode(group): Promise<{ code: string; expiresAt: number }> {
            const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
            const bytes = Buffer.from(randomHex(8), 'hex')
            let code = ''
            for (const byte of bytes) {
                code += alphabet.charAt(byte % alphabet.length)
            }
            const now = Date.now()
            const expiresAt = now + PAIRING_TTL_MS
            await store.setDoc(config.collections.pairings, sha256Hex(code), {
                group,
                used: false,
                usedByClientId: null,
                expiresAt,
                createdAt: now,
                expireAt: expiresAt,
            })
            return { code, expiresAt }
        },

        async pairDevice(pairingCode, deviceName): Promise<PairingResult> {
            const normalizedCode = pairingCode.trim()
            if (normalizedCode.length !== 8 || !/^[A-HJ-NP-Z2-9]{8}$/u.test(normalizedCode)) {
                throw badRequest(LIFECYCLE_MESSAGES.pairingLength)
            }
            // 设备名会进库并回显到设备列表：剔除控制字符并按码点截断，避免日志注入与半代理对
            const normalizedName = sanitizeText(deviceName, DEVICE_NAME_MAX_LENGTH)
            if (normalizedName.length === 0) throw badRequest(LIFECYCLE_MESSAGES.deviceNameInvalid)
            const pairingId = sha256Hex(normalizedCode)
            const pairing = await store.getDoc(config.collections.pairings, pairingId)
            if (pairing === null) throw authInvalid(LIFECYCLE_MESSAGES.pairingInvalid)

            const [masterKey] = config.masterKeys
            if (masterKey === undefined) throw internalError(LIFECYCLE_MESSAGES.missingMasterKey)
            const clientId = `dev-${randomHex(3)}`
            const clientSecret = createToken()
            const rawGroup = pairing['group']
            if (typeof rawGroup !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(rawGroup)) {
                throw badRequest(LIFECYCLE_MESSAGES.pairingInvalid)
            }
            const group = rawGroup
            // 过期判断与未使用状态一并进入原子占位条件，避免临界时刻领取过期码或重复领取
            const isClaimed = await store.updateWhereGt(
                config.collections.pairings,
                pairingId,
                'expiresAt',
                Date.now(),
                { used: true, usedByClientId: clientId },
                { used: false },
            )
            if (isClaimed !== 1) throw authInvalid(LIFECYCLE_MESSAGES.pairingInvalid)

            const now = Date.now()
            const clientDoc: Record<string, unknown> = {
                deviceId: `device-${randomHex(6)}`,
                group,
                role: 'member',
                deviceName: normalizedName,
                status: 'active',
                secretCipher: encryptSecret(clientSecret, masterKey),
                secretCipherNext: null,
                actions: config.defaultActions ?? [...DEFAULT_DEVICE_ACTIONS],
                accounts: [],
                qps: 5,
                burst: 10,
                dailyQuota: { ...DEFAULT_DAILY_QUOTA },
                createdAt: now,
                lastSeenAt: null,
            }
            // clientId 只有 24 位熵：原子占位，碰撞时换 ID 并同步配对记录，避免覆盖既有设备
            const createdClientId = await claimClientId(clientDoc, pairingId, clientId)
            return { clientId: createdClientId, clientSecret, accountHints: await listAccountHints(group) }
        },

        createSession: sessions.createSession,
        refreshSession: sessions.refreshSession,
        refreshSessionForClient: sessions.refreshSessionForClient,
        revokeSession: sessions.revokeSession,
        revokeAllSessions: sessions.revokeAllSessions,

        async disableClient(clientId): Promise<void> {
            const updated = await store.updateDoc(config.collections.clients, clientId, { status: 'disabled' })
            if (updated !== 1) return
            store.invalidateClientCache(clientId)
            await sessions.revokeAllSessions(clientId)
        },

        async readClient(clientId): Promise<ClientRecord | null> {
            const read = await store.getClient(clientId)
            return read.record
        },

        touchSession: sessions.touchSession,

        /** 按偏移分页：cursor 为下一页起始偏移（0 起），排序稳定字段为 lastSeenAt */
        async listDevices(group, limit, cursor): Promise<readonly DeviceDescriptor[]> {
            const safeLimit = Number.isFinite(limit) ? Math.min(100, Math.max(1, limit)) : 1
            const safeCursor = cursor !== null && Number.isFinite(cursor) ? Math.max(0, cursor) : 0
            const rows = await store.queryDocs(
                config.collections.clients,
                { group },
                {
                    limit: safeLimit,
                    skip: safeCursor,
                    orderByField: 'lastSeenAt',
                    orderDirection: 'desc',
                },
            )
            const activeCounts = rows.length === 0
                ? {}
                : await store.countGroupedDocs(config.collections.sessions, { status: 'active' }, 'clientId')
            const descriptors: DeviceDescriptor[] = []
            for (const row of rows) {
                const id = row['_id']
                if (typeof id !== 'string') continue
                const numericLastSeen = typeof row['lastSeenAt'] === 'number' ? row['lastSeenAt'] : null
                const deviceName = row['deviceName']
                const status = row['status']
                descriptors.push({
                    clientId: id,
                    deviceName: typeof deviceName === 'string' ? deviceName : id,
                    status: typeof status === 'string' ? status : 'unknown',
                    lastSeenAt: numericLastSeen,
                    activeSessions: activeCounts[id] ?? 0,
                })
            }
            return descriptors
        },

        async promoteNextSecret(clientId): Promise<boolean> {
            const fresh = await store.getDoc(config.collections.clients, clientId)
            const nextCipher = fresh?.['secretCipherNext']
            if (typeof nextCipher !== 'string' || nextCipher.length === 0) return false
            // 只有当前主密钥能解出下一槽，提升后才不会在旧密钥下线后把设备锁死
            const [currentKey] = config.masterKeys
            if (currentKey === undefined) return false
            try {
                decryptSecret(nextCipher, [currentKey])
            } catch {
                return false
            }
            const updated = await store.updateWhere(
                config.collections.clients,
                { _id: clientId, secretCipherNext: nextCipher },
                { secretCipher: nextCipher, secretCipherNext: null },
            )
            if (updated !== 1) return false
            store.invalidateClientCache(clientId)
            return true
        },

        async ensureActions(clientId, actions): Promise<boolean> {
            const clientRead = await store.getClient(clientId)
            if (clientRead.record === null) return false
            // 裸 * 与空串会让设备自我 DoS，入口直接拒绝
            if (actions.some((action) => action.length === 0 || action === '*')) return false
            for (let attempt = 0; attempt < 2; attempt += 1) {
                // 绕过 60 秒档案缓存直读最新动作
                const fresh = await store.getDoc(config.collections.clients, clientId)
                const rawActions = fresh?.['actions']
                const currentActions = Array.isArray(rawActions) && rawActions.every((item): item is string => typeof item === 'string')
                    ? rawActions
                    : clientRead.record.actions
                const missing = actions.filter((action) => !currentActions.includes(action))
                if (missing.length === 0) return true
                // 数组 CAS：仅当当前值仍是读到的快照时追加，避免并发覆盖
                const updated = await store.appendWhereArray(
                    config.collections.clients,
                    clientId,
                    'actions',
                    currentActions,
                    missing,
                )
                if (updated !== 1) continue
                store.invalidateClientCache(clientId)
                return true
            }
            return false
        },
    }
}
