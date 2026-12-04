/**
 * cloudbase 函数集合名与元数据标识：本函数管理的数据库集合在此收口。
 * 复用约定：设备鉴权集合来自公共设置，不在本函数重复声明同名字符串；
 * 账号、日志、用量与治理集合由本函数独占声明。
 * 关键约束：集合名即数据库契约，变更须同步平台初始化清单；本函数建表并独占读写；
 * 治理集合的文档都带 expireAt，由条件删除清理，不得依赖平台 TTL 能力。
 */
import type { DeviceAuthCollections } from '../../../packages/device-auth/src'
import { SHARED_COLLECTIONS } from '../../../packages/runtime/src/shared/collections'

/** cloudbase 函数管理的集合：共用部分来自公共设置，其余为本函数专属 */
export const CLOUDBASE_COLLECTIONS = {
    ...SHARED_COLLECTIONS,
    accounts: 'cb_accounts',
    logs: 'cb_request_logs',
    usage: 'cb_usage',
    quotas: 'cb_quotas',
    rateLimits: 'cb_rate_limits',
    lockouts: 'cb_lockouts',
    circuits: 'cb_circuits',
    meta: 'cb_meta',
    accessRules: 'cb_access_rules',
} as const

/** 注入共享设备鉴权域的集合名 */
export const DEVICE_AUTH_COLLECTIONS: DeviceAuthCollections = SHARED_COLLECTIONS

/** 平台元数据固定文档标识 */
export const META_DOC_ID = 'cloudbase-platform'

/** 来源 IP 诊断结果文档标识：只记录 requestContext 的键名清单，不含任何取值 */
export const META_IP_DIAGNOSTIC = 'ip-diagnostic'

/** 来源准入配置单标识：白名单模式只放行命中规则的来源，黑名单模式只拒绝命中规则的来源 */
export const ACCESS_CONTROL_CONFIG_ID = 'access-control-config'
