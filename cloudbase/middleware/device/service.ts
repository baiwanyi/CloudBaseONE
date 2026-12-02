/**
 * 设备鉴权生命周期服务：配对码占用、设备凭据签发、会话建立与轮换、设备吊销与列表。
 * 复用约定：数据库能力由调用方注入的 DeviceAuthStore 提供，配置由 DeviceAuthConfig 提供，
 * 本域不读取环境变量、不引用任何云函数模块，也不关心公众号业务动作。
 * 关键约束：配对码与刷新令牌只以摘要落库；refresh 轮换后立即作废旧会话；旧刷新令牌重用
 * 一律按泄露处理，吊销该设备全部会话。
 */
import { DEFAULT_DEVICE_ACTIONS, DEVICE_AUTH_COLLECTIONS, PAIRING_TTL_MS } from './constants'
import { createToken, encryptSecret, randomHex, sha256Hex } from './crypto'
import { authInvalid, badRequest, internalError } from './errors'
import { LIFECYCLE_MESSAGES } from './messages'
import { createSessionManager } from './session-manager'
import type { DeviceAuthConfig, DeviceAuthStore, DeviceDescriptor, PairingResult, SessionGrant } from './types'

/** 设备鉴权生命周期接口 */
export interface DeviceAuthLifecycle {
    readonly issuePairingCode: (group: string) => Promise<{ code: string; expiresAt: number }>
    readonly pairDevice: (pairingCode: string, deviceName: string) => Promise<PairingResult>
    readonly createSession: (clientId: string, deviceId: string, ua: string) => Promise<SessionGrant>
    readonly refreshSession: (refreshToken: string, ua: string) => Promise<SessionGrant>
    readonly revokeSession: (sessionId: string) => Promise<void>
    readonly revokeAllSessions: (clientId: string) => Promise<void>
    readonly disableClient: (clientId: string) => Promise<void>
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

    const sessions = createSessionManager(store)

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
            await store.setDoc(DEVICE_AUTH_COLLECTIONS.pairings, sha256Hex(code), {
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
            if (normalizedCode.length !== 8) throw badRequest(LIFECYCLE_MESSAGES.pairingLength)
            if (deviceName.trim().length === 0 || deviceName.length > 40) throw badRequest(LIFECYCLE_MESSAGES.deviceNameInvalid)
            const pairingId = sha256Hex(normalizedCode)
            const pairing = await store.getDoc(DEVICE_AUTH_COLLECTIONS.pairings, pairingId)
            if (pairing === null) throw authInvalid(LIFECYCLE_MESSAGES.pairingInvalid)
            const expiresAt = pairing['expiresAt']
            if (typeof expiresAt !== 'number' || expiresAt <= Date.now()) throw authInvalid(LIFECYCLE_MESSAGES.pairingExpired)

            const [masterKey] = config.masterKeys
            if (masterKey === undefined) throw internalError(LIFECYCLE_MESSAGES.missingMasterKey)
            let clientId = `dev-${randomHex(3)}`
            const clientSecret = createToken()
            const group = typeof pairing['group'] === 'string' ? pairing['group'] : 'home'
            const isClaimed = await store.updateWhere(
                DEVICE_AUTH_COLLECTIONS.pairings,
                { _id: pairingId, used: false },
                { used: true, usedByClientId: clientId },
            )
            if (isClaimed !== 1) throw authInvalid(LIFECYCLE_MESSAGES.pairingUsed)

            const now = Date.now()
            const clientDoc: Record<string, unknown> = {
                deviceId: `device-${randomHex(6)}`,
                group,
                role: 'member',
                deviceName: deviceName.trim(),
                status: 'active',
                secretCipher: encryptSecret(clientSecret, masterKey),
                secretCipherNext: null,
                actions: config.defaultActions ?? [...DEFAULT_DEVICE_ACTIONS],
                accounts: [],
                qps: 5,
                burst: 10,
                dailyQuota: { read: 5000, write: 300, upload: 100, publish: 5 },
                createdAt: now,
                lastSeenAt: null,
            }
            // clientId 只有 24 位熵：原子占位，碰撞时换 ID 并同步配对记录，避免覆盖既有设备
            let isCreated = false
            for (let attempt = 0; attempt < 3; attempt += 1) {
                isCreated = await store.insertDoc(DEVICE_AUTH_COLLECTIONS.clients, clientId, clientDoc)
                if (isCreated) break
                const nextClientId = `dev-${randomHex(3)}`
                await store.updateWhere(
                    DEVICE_AUTH_COLLECTIONS.pairings,
                    { _id: pairingId, usedByClientId: clientId },
                    { usedByClientId: nextClientId },
                )
                clientId = nextClientId
            }
            if (!isCreated) throw internalError(LIFECYCLE_MESSAGES.clientIdConflict)
            return { clientId, clientSecret, accountHints: await listAccountHints(group) }
        },

        createSession: sessions.createSession,
        refreshSession: sessions.refreshSession,
        revokeSession: sessions.revokeSession,
        revokeAllSessions: sessions.revokeAllSessions,

        async disableClient(clientId): Promise<void> {
            await store.updateDoc(DEVICE_AUTH_COLLECTIONS.clients, clientId, { status: 'disabled' })
            store.invalidateClientCache(clientId)
            await sessions.revokeAllSessions(clientId)
        },

        touchSession: sessions.touchSession,

        async listDevices(group, limit, cursor): Promise<readonly DeviceDescriptor[]> {
            const rows = await store.queryDocs(
                DEVICE_AUTH_COLLECTIONS.clients,
                { group },
                { limit: 1000, orderByField: 'lastSeenAt', orderDirection: 'desc' },
            )
            const startIndex = cursor === null ? 0 : rows.findIndex((row) => row['lastSeenAt'] === cursor) + 1
            const descriptors: DeviceDescriptor[] = []
            for (const row of rows.slice(startIndex)) {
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
                    activeSessions: (await sessions.listActiveSessions(id, 'desc')).length,
                })
                if (descriptors.length >= limit) break
            }
            return descriptors
        },

        async ensureActions(clientId, actions): Promise<boolean> {
            const clientRead = await store.getClient(clientId)
            if (clientRead.record === null) return false
            for (let attempt = 0; attempt < 2; attempt += 1) {
                // 绕过 60 秒档案缓存直读最新动作
                const fresh = await store.getDoc(DEVICE_AUTH_COLLECTIONS.clients, clientId)
                const rawActions = fresh?.['actions']
                const currentActions = Array.isArray(rawActions) && rawActions.every((item): item is string => typeof item === 'string')
                    ? rawActions
                    : clientRead.record.actions
                const missing = actions.filter((action) => !currentActions.includes(action))
                if (missing.length === 0) return true
                const updated = await store.updateDoc(DEVICE_AUTH_COLLECTIONS.clients, clientId, {
                    actions: [...currentActions, ...missing],
                })
                if (updated !== 1) return false
                store.invalidateClientCache(clientId)
                // 回读校验：并发写入可能覆盖本次追加，未全部落库则重试一轮
                const check = await store.getDoc(DEVICE_AUTH_COLLECTIONS.clients, clientId)
                const checkRaw = check?.['actions']
                const checkActions = Array.isArray(checkRaw) && checkRaw.every((item): item is string => typeof item === 'string')
                    ? checkRaw
                    : []
                if (actions.every((action) => checkActions.includes(action))) return true
            }
            return false
        },
    }
}
