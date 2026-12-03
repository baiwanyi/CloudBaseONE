/**
 * 平台初始化端点：建齐设备鉴权所需集合并写入平台元数据。
 * 复用约定：集合清单与数据库句柄统一来自 lib/store，响应经 lib/response 组装成统一包络。
 * 关键约束：调用方须持有服务端 API Key；重复初始化不覆盖既有创建时间，不回显环境 ID 与密钥。
 */
import type { DispatchResult } from '../../../packages/runtime/src/middleware'
import { getConfig } from '../lib/config'
import { CLOUDBASE_COLLECTIONS, META_DOC_ID } from '../lib/constants'
import { okResult, type RoutePayload, type RouteScope } from '../lib/response'
import { createStore, ensureCollections } from '../lib/store'

/** 建齐集合并写入元数据：重复调用只刷新更新时间 */
export async function initializePlatform(scope: RouteScope): Promise<DispatchResult<RoutePayload<unknown>>> {
    const config = getConfig()
    const collections = await ensureCollections(config)
    const store = createStore(config)
    const existing = await store.getDoc(CLOUDBASE_COLLECTIONS.meta, META_DOC_ID)
    await store.setDoc(CLOUDBASE_COLLECTIONS.meta, META_DOC_ID, {
        createdAt: existing === null ? Date.now() : existing['createdAt'],
        envId: config.envId,
        schemaVersion: 1,
        updatedAt: Date.now(),
    })
    return okResult(scope, 'platform/init', { collections: [...collections] })
}
