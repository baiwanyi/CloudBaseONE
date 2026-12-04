/**
 * 会话生命周期集成测试：配对码并发占用、续期轮换与宽限、refresh 重用检测、设备列表分页、设备级吊销。
 * 复用约定：配对码与令牌都只以摘要落库，断言时一律用摘要作主键查询，确认库内无明文。
 * 关键约束：轮换宽限期内的重复提交按安全重试处理；超出宽限期的旧 refreshToken 重用必须触发
 * 「吊销该设备全部会话」，这是泄露处置的唯一手段；设备列表的会话计数必须走 countDocs。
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
    listDevices,
    pairDevice,
    refreshSession,
    revokeSession,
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

    it('续期轮换后旧 refreshToken 在宽限期内按安全重试处理', async () => {
        const suffix = uniqueSuffix()
        const client = await createTestClient(`dev-${suffix}`)
        const grant = await createSession(client._id, client.deviceId, 'vscode/1.0 win32')
        const refreshed = await refreshSession(grant.refreshToken, 'vscode/1.0 win32')
        expect(refreshed.sessionToken).not.toBe(grant.sessionToken)
        expect(refreshed.refreshToken).not.toBe(grant.refreshToken)

        // 宽限期内重复提交：客户端多半没收到上一次响应，应再签一次而不是吊销全部会话
        const retried = await refreshSession(grant.refreshToken, 'vscode/1.0 win32')
        expect(retried.refreshToken).not.toBe(refreshed.refreshToken)

        await expect(
            verifySessionRequest({ sessionToken: refreshed.sessionToken, action: 'cloudbase.info', account: null }),
        ).resolves.toMatchObject({ kind: 'session' })
    })

    it('超出宽限期重用旧 refreshToken 触发吊销该设备全部会话', async () => {
        const suffix = uniqueSuffix()
        const client = await createTestClient(`dev-${suffix}`)
        const grant = await createSession(client._id, client.deviceId, 'vscode/1.0 win32')
        const refreshed = await refreshSession(grant.refreshToken, 'vscode/1.0 win32')

        // 把轮换时间推到宽限期之外，模拟迟到的重放请求
        await createStore(getConfig()).updateDoc(
            SHARED_COLLECTIONS.sessions,
            sha256Hex(grant.sessionToken),
            { rotatedAt: Date.now() - 120_000 },
        )

        await expect(refreshSession(grant.refreshToken, 'vscode/1.0 win32')).rejects.toMatchObject({
            code: 'AUTH_REVOKED',
        })
        // 新会话也应被一并吊销（泄露处置：吊销该设备全部会话）
        await expect(
            verifySessionRequest({ sessionToken: refreshed.sessionToken, action: 'cloudbase.info', account: null }),
        ).rejects.toMatchObject({ code: 'AUTH_INVALID' })
    })

    it('设备列表按偏移分页，活跃会话数由 countDocs 统计', async () => {
        const suffix = uniqueSuffix()
        const group = `list-${suffix}`
        const client = await createTestClient(`dev-${suffix}`, { group })
        const grant = await createSession(client._id, client.deviceId, 'vscode/1.0 win32')

        const page = await listDevices(group, 20, 0)
        expect(page.find((item) => item.clientId === client._id)?.activeSessions).toBe(1)

        // 偏移超出总数时应返回空页，验证 skip 语义
        expect(await listDevices(group, 20, 1_000)).toEqual([])

        await revokeSession(sha256Hex(grant.sessionToken))
        const after = await listDevices(group, 20, 0)
        expect(after.find((item) => item.clientId === client._id)?.activeSessions).toBe(0)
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
            verifySessionRequest({ sessionToken: grant.sessionToken, action: 'cloudbase.info', account: null }),
        ).rejects.toMatchObject({ code: 'AUTH_INVALID' })
    })
})
