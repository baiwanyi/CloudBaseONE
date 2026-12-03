/**
 * 集成测试夹具：测试环境检测、配置注入、集合清理与唯一键生成。
 * 复用约定：只连独立的测试 envId（`CLOUDBASE_TEST_ENV_ID`），并把上游指向本地 mock；
 * 未配置测试环境时全部用例跳过，避免误连生产库。
 * 关键约束：每个用例使用带随机后缀的键，避免与真实数据或其它用例相互污染；
 * 清理只针对本夹具生成的标识，不做全表扫描删除。
 */
import type { AccountRecord, ClientRecord } from '../../cloudfunctions/wechat/types'
import { resetDatabaseHandle as resetDeviceAuthDatabaseHandle } from '../../cloudfunctions/cloudbase/lib/store'
import { resetTokenCache } from '../../cloudfunctions/wechat/lib/accessToken'
import { resetBuckets } from '../../cloudfunctions/wechat/lib/admission'
import { resetCircuitCache } from '../../cloudfunctions/wechat/lib/circuit'
import { getPrimaryMasterKey, resetConfigCache } from '../../cloudfunctions/wechat/lib/config'
import { COLLECTIONS } from '../../cloudfunctions/wechat/lib/constants'
import { resetIpGuard } from '../../cloudfunctions/wechat/lib/ipPolicy'
import { resetLogQueue } from '../../cloudfunctions/wechat/lib/logger'
import { clearReadCache, removeDoc, resetDatabaseHandle, setDoc } from '../../cloudfunctions/wechat/lib/repository'
import { SHARED_COLLECTIONS } from '../../packages/runtime/src/shared/collections'
import { resetFailureTable } from '../../packages/wechat-auth/src'
import { encryptSecret, randomHex } from '../../packages/wechat-auth/src/crypto'

/** 测试环境 ID：未设置时集成测试整体跳过 */
const TEST_ENV_ID = process.env['CLOUDBASE_TEST_ENV_ID'] ?? ''

/** 是否具备集成测试条件 */
export const hasTestEnv = TEST_ENV_ID.length > 0

/** 生成的测试标识，供收尾清理 */
const createdIds: { collection: string; id: string }[] = []

/** 注入测试配置：主密钥固定为可复现的 32 字节，上游指向 mock */
export function applyTestConfig(mockOrigin: string): void {
    // 本地进程没有云函数上下文，用管理端凭据连测试环境；凭据由调用方通过环境变量注入
    process.env['CLOUDBASE_OPS_MODE'] = '1'
    process.env['CLOUDBASE_ENV_ID'] = TEST_ENV_ID
    process.env['CLOUDBASE_MASTER_KEY'] = Buffer.alloc(32, 7).toString('base64')
    process.env['WECHAT_API_ORIGIN'] = mockOrigin
    process.env['CLOUDBASE_TIMEOUT_MS'] = '800'
    process.env['WECHAT_UPLOAD_TIMEOUT_MS'] = '1200'
    process.env['CLOUDBASE_REFRESH_LOCK_TIMEOUT_MS'] = '400'
    process.env['CLOUDBASE_MAX_ATTEMPTS'] = '3'
    process.env['WECHAT_TOKEN_MODE'] = 'standard'
    resetConfigCache()
    resetDatabaseHandle()
    resetDeviceAuthDatabaseHandle()
}

/** 生成唯一后缀，避免用例之间相互覆盖 */
export function uniqueSuffix(): string {
    return randomHex(4)
}

/** 登记一个待清理的主键 */
export function trackForCleanup(collection: string, id: string): void {
    createdIds.push({ collection, id })
}

/** 清理本夹具创建的数据 */
export async function cleanupTracked(): Promise<void> {
    const pending = createdIds.splice(0, createdIds.length)
    for (const item of pending) {
        try {
            await removeDoc(item.collection, item.id)
        } catch (error) {
            if (!(error instanceof Error)) {
                throw error
            }
        }
    }
}

/** 常用集合名的简写 */
export const COLLECTION_NAMES = COLLECTIONS

/** 造一个测试账号记录并落库，返回其内存形态 */
export async function createTestAccount(alias: string, appid: string): Promise<AccountRecord> {
    const secretCipher = encryptSecret(`secret-${appid}`, getPrimaryMasterKey())
    await setDoc(COLLECTIONS.accounts, alias, {
        appid,
        secretCipher,
        verified: true,
        status: 'active',
        note: '集成测试',
        createdAt: Date.now(),
    })
    trackForCleanup(COLLECTIONS.accounts, alias)
    return { _id: alias, appid, secretCipher, verified: true, status: 'active', note: '集成测试', createdAt: Date.now() }
}

/** 造一个测试客户端记录并落库，返回其内存形态 */
export async function createTestClient(
    clientId: string,
    overrides: Partial<ClientRecord> = {},
): Promise<ClientRecord> {
    const now = Date.now()
    const record: ClientRecord = {
        _id: clientId,
        deviceId: `device-${clientId}`,
        group: 'test-group',
        role: 'owner',
        deviceName: '集成测试设备',
        status: 'active',
        secretCipher: encryptSecret(`client-secret-${clientId}`, getPrimaryMasterKey()),
        secretCipherNext: null,
        actions: ['menu.*', 'draft.*', 'datacube.*', 'showqrcode', 'qrcode.*', 'material.*', 'comment.*', 'user.*', 'tag.*', 'freepublish.*'],
        accounts: [],
        qps: 5,
        burst: 10,
        dailyQuota: { read: 5000, write: 300, upload: 100, publish: 5 },
        createdAt: now,
        lastSeenAt: null,
        ...overrides,
    }
    await setDoc(SHARED_COLLECTIONS.clients, clientId, {
        deviceId: record.deviceId,
        group: record.group,
        role: record.role,
        deviceName: record.deviceName,
        status: record.status,
        secretCipher: record.secretCipher,
        secretCipherNext: record.secretCipherNext,
        actions: [...record.actions],
        accounts: [...record.accounts],
        qps: record.qps,
        burst: record.burst,
        dailyQuota: { ...record.dailyQuota },
        createdAt: record.createdAt,
        lastSeenAt: record.lastSeenAt,
    })
    trackForCleanup(SHARED_COLLECTIONS.clients, clientId)
    return record
}

/** 清空进程内缓存：换模块实例前调用，避免读到上一个用例的状态 */
export function resetRuntimeState(): void {
    clearReadCache()
    resetTokenCache()
    resetBuckets()
    resetCircuitCache()
    resetIpGuard()
    resetFailureTable()
    resetLogQueue()
    resetConfigCache()
    resetDatabaseHandle()
    resetDeviceAuthDatabaseHandle()
}
