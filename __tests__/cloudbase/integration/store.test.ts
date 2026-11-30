/**
 * 存储层降级集成测试：数据库回源失败时，已缓存的客户端可继续只读、写动作被拒。
 * 复用约定：用 `expireReadCacheForTest` 把缓存条目标记为过期但保留其值，再用不存在的环境 ID
 * 触发回源失败，从而验证「过期缓存兜底」而非「缓存命中」。
 * 关键约束：降级期间必须标记 isDegraded，入口据此跳过配额自增并拒绝非幂等写动作；
 * 没有缓存的客户端应得到 StoreUnavailableError（由入口映射为 500）。
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { applyTestConfig, cleanupTracked, createTestClient, hasTestEnv, resetRuntimeState, uniqueSuffix } from './harness'
import { resetConfigCache } from '../../../cloudbase/cloudfunctions/wechat/lib/config'
import { getClient, resetDatabaseHandle, expireReadCacheForTest, StoreUnavailableError } from '../../../cloudbase/cloudfunctions/wechat/lib/repository'

describe.skipIf(!hasTestEnv)('存储层降级', () => {
    beforeEach(() => {
        applyTestConfig('http://127.0.0.1:1')
        resetRuntimeState()
    })

    afterAll(async () => {
        await cleanupTracked()
        resetDatabaseHandle()
        resetConfigCache()
    })

    it('缓存命中时正常读取，不标记降级', async () => {
        const suffix = uniqueSuffix()
        const client = await createTestClient(`dev-${suffix}`)
        const result = await getClient(client._id)
        expect(result.record?._id).toBe(client._id)
        expect(result.isDegraded).toBe(false)
    })

    it('回源失败且有旧档案时返回旧档案并标记降级', async () => {
        const suffix = uniqueSuffix()
        const client = await createTestClient(`dev-${suffix}`)
        await getClient(client._id)

        expireReadCacheForTest()
        process.env['CLOUDBASE_ENV_ID'] = 'env-does-not-exist-integration-test'
        resetConfigCache()
        resetDatabaseHandle()

        const degraded = await getClient(client._id)
        expect(degraded.isDegraded).toBe(true)
        expect(degraded.record?._id).toBe(client._id)
    })

    it('回源失败且无缓存时抛 StoreUnavailableError', async () => {
        process.env['CLOUDBASE_ENV_ID'] = 'env-does-not-exist-integration-test'
        resetConfigCache()
        resetDatabaseHandle()
        await expect(getClient('dev-never-cached')).rejects.toBeInstanceOf(StoreUnavailableError)
    })
})
