/**
 * 熔断集成测试：状态落库、到期半开、探测权 CAS 唯一性。
 * 复用约定：熔断状态写在 `wx_circuits`，多实例共享；用例直接改 until 模拟「到期」。
 * 关键约束：到期后只允许 1 个探测请求通过，其余继续 503，避免恢复瞬间被积压请求打垮。
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { applyTestConfig, cleanupTracked, hasTestEnv, resetRuntimeState, trackForCleanup, uniqueSuffix } from './harness'
import { assertCircuitClosed, recordCircuitFailure, toCircuitId } from '../../../cloudbase/cloudfunctions/wechat/lib/circuit'
import { COLLECTIONS } from '../../../cloudbase/cloudfunctions/wechat/lib/constants'
import { getDoc, setDoc } from '../../../cloudbase/cloudfunctions/wechat/lib/repository'

describe.skipIf(!hasTestEnv)('熔断与半开探测', () => {
    beforeEach(() => {
        applyTestConfig('http://127.0.0.1:1')
        resetRuntimeState()
    })

    afterAll(async () => {
        await cleanupTracked()
    })

    it('40164 打开账号级熔断，后续请求直接 503', async () => {
        const account = `acc-${uniqueSuffix()}`
        await recordCircuitFailure(account, 'menu.get', 40164, 'delivered')
        const circuitId = toCircuitId(account, '*')
        trackForCleanup(COLLECTIONS.circuits, circuitId)

        const record = await getDoc(COLLECTIONS.circuits, circuitId)
        expect(record?.['state']).toBe('open')
        await expect(assertCircuitClosed(account, 'draft.add')).rejects.toMatchObject({ code: 'CIRCUIT_OPEN' })
    })

    it('45009 只熔断该动作，账号其它动作不受影响', async () => {
        const account = `acc-${uniqueSuffix()}`
        await recordCircuitFailure(account, 'freepublish.submit', 45009, 'delivered')
        trackForCleanup(COLLECTIONS.circuits, toCircuitId(account, 'freepublish.submit'))

        await expect(assertCircuitClosed(account, 'freepublish.submit')).rejects.toMatchObject({
            code: 'CIRCUIT_OPEN',
        })
        await expect(assertCircuitClosed(account, 'menu.get')).resolves.toBeUndefined()
    })

    it('到期后只放行 1 个探测请求', async () => {
        const account = `acc-${uniqueSuffix()}`
        const circuitId = toCircuitId(account, '*')
        trackForCleanup(COLLECTIONS.circuits, circuitId)
        await setDoc(COLLECTIONS.circuits, circuitId, {
            state: 'open',
            until: Date.now() - 1000,
            failures: 1,
            openedAt: Date.now() - 61_000,
            updatedAt: Date.now() - 61_000,
        })

        const results = await Promise.allSettled([
            assertCircuitClosed(account, 'menu.get'),
            assertCircuitClosed(account, 'menu.get'),
            assertCircuitClosed(account, 'menu.get'),
        ])
        const granted = results.filter((item) => item.status === 'fulfilled')
        expect(granted).toHaveLength(1)
    })

    it('连续网络错误达到阈值后熔断账号', async () => {
        const account = `acc-${uniqueSuffix()}`
        const circuitId = toCircuitId(account, '*')
        trackForCleanup(COLLECTIONS.circuits, circuitId)
        for (let index = 0; index < 5; index += 1) {
            await recordCircuitFailure(account, 'menu.get', null, 'notDelivered')
        }
        await expect(assertCircuitClosed(account, 'menu.get')).rejects.toMatchObject({ code: 'CIRCUIT_OPEN' })
    })
})
