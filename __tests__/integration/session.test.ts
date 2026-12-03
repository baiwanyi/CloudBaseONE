/**
 * 会话生命周期集成测试：配对码并发占用、续期轮换、refresh 重用检测、设备级吊销。
 * 复用约定：配对码与令牌都只以摘要落库，断言时一律用摘要作主键查询，确认库内无明文。
 * 关键约束：旧 refreshToken 第二次出现必须触发「吊销该设备全部会话」，这是泄露处置的唯一手段。
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
    applyTestConfig,
    cleanupTracked,
    createTestClient,
    hasTestEnv,
    resetRuntimeState,
    trackForCleanup,
    uniqueSuffix,
} from './harness'
import {
    createSession,
    disableClient,
    issuePairingCode,
    pairDevice,
    refreshSession,
    verifySessionRequest,
} from '../../cloudfunctions/cloudbase/lib/deviceAuth'
import { getConfig } from '../../cloudfunctions/cloudbase/lib/config'
import { createStore } from '../../cloudfunctions/cloudbase/lib/store'
import { SHARED_COLLECTIONS } from '../../packages/runtime/src/shared/collections'
import { sha256Hex } from '../../packages/device-auth/src/crypto'

describe.skipIf(!hasTestEnv)('会话生命周期', () => {
    beforeEach(() => {
        applyTestConfig()
        resetRuntimeState()
    })

    afterAll(async () => {
        await cleanupTracked()
    })

    it('并发使用同一配对码只有 1 次成功', async () => {
        const group = 'test-group'
        const { code } = await issuePairingCode(group)
        trackForCleanup(SHARED_COLLECTIONS.pairings, sha256Hex(code))

        const results = await Promise.allSettled([pairDevice(code, '设备A'), pairDevice(code, '设备B')])
        const fulfilled = results.filter((item) => item.status === 'fulfilled')
        expect(fulfilled).toHaveLength(1)
        for (const item of fulfilled) {
            if (item.status === 'fulfilled') {
                trackForCleanup(SHARED_COLLECTIONS.clients, item.value.clientId)
            }
        }
    })

    it('配对码二次使用被拒', async () => {
        const { code } = await issuePairingCode('test-group')
        trackForCleanup(SHARED_COLLECTIONS.pairings, sha256Hex(code))
        const first = await pairDevice(code, '设备A')
        trackForCleanup(SHARED_COLLECTIONS.clients, first.clientId)
        await expect(pairDevice(code, '设备B')).rejects.toMatchObject({ code: 'AUTH_INVALID' })
    })

    it('续期轮换后旧 refreshToken 失效并吊销该设备全部会话', async () => {
        const suffix = uniqueSuffix()
        const client = await createTestClient(`dev-${suffix}`)
        const grant = await createSession(client._id, client.deviceId, 'vscode/1.0 win32')
        const refreshed = await refreshSession(grant.refreshToken, 'vscode/1.0 win32')
        expect(refreshed.sessionToken).not.toBe(grant.sessionToken)
        expect(refreshed.refreshToken).not.toBe(grant.refreshToken)

        await expect(refreshSession(grant.refreshToken, 'vscode/1.0 win32')).rejects.toMatchObject({
            code: 'AUTH_REVOKED',
        })
        // 新会话也应被一并吊销（泄露处置：吊销该设备全部会话）
        await expect(
            verifySessionRequest({ sessionToken: refreshed.sessionToken, action: null, account: null }),
        ).rejects.toMatchObject({ code: 'AUTH_INVALID' })
    })

    it('设备被停用后其会话立即失效，且库内只有摘要', async () => {
        const suffix = uniqueSuffix()
        const client = await createTestClient(`dev-${suffix}`)
        const grant = await createSession(client._id, client.deviceId, 'vscode/1.0 win32')

        const sessionId = sha256Hex(grant.sessionToken)
        const raw = await createStore(getConfig()).getDoc(SHARED_COLLECTIONS.sessions, sessionId)
        expect(raw).not.toBeNull()
        expect(JSON.stringify(raw)).not.toContain(grant.sessionToken)

        await disableClient(client._id)
        await expect(
            verifySessionRequest({ sessionToken: grant.sessionToken, action: null, account: null }),
        ).rejects.toMatchObject({ code: 'AUTH_INVALID' })
    })
})
