/**
 * cloudbase 函数集合名与元数据标识：本函数管理的数据库集合在此收口。
 * 复用约定：设备鉴权集合来自公共设置，治理集合同样从 runtime 共享层取用，
 * 不再在本函数重复声明同名字符串；账号、日志与用量集合由本函数独占声明。
 * 关键约束：治理集合由 wechat 函数建表，本函数只读写不建表，故不进入平台初始化清单。
 */
import type { DeviceAuthCollections } from '../../../packages/wechat-auth/src'
import { SHARED_COLLECTIONS, WECHAT_COLLECTIONS } from '../../../packages/runtime/src/shared/collections'

/** cloudbase 函数管理的集合：共用部分来自公共设置，其余为本函数专属 */
export const CLOUDBASE_COLLECTIONS = {
    ...SHARED_COLLECTIONS,
    accounts: 'cb_accounts',
    logs: 'cb_request_logs',
    usage: 'cb_usage',
    meta: 'cb_meta',
} as const

/** 链式代理接管的公众号治理集合：定义来自共享层，与 wechat 侧引用同一份 */
export const GOVERNANCE_COLLECTIONS = {
    idempotency: WECHAT_COLLECTIONS.idempotency,
    quota: WECHAT_COLLECTIONS.quota,
    circuits: WECHAT_COLLECTIONS.circuits,
} as const

/** 注入共享设备鉴权域的集合名 */
export const DEVICE_AUTH_COLLECTIONS: DeviceAuthCollections = SHARED_COLLECTIONS

/** 平台元数据固定文档标识 */
export const META_DOC_ID = 'cloudbase-platform'
