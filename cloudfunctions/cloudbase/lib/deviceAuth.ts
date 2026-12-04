/**
 * 统一云函数设备鉴权装配：向共享 device-auth 域注入配置与存储，提供配对、会话与校验能力。
 * 复用约定：本文件只做依赖装配与方法转发，不实现配对、会话或验签；账号提示只读取平台登记状态。
 * 关键约束：数据库句柄惰性初始化，导入模块时不读取环境变量；会话校验复用同一档案缓存，
 * 云开发信息端点只授予 cloudbase.info 动作，不接触任何密钥原文。
 */
import { defaultActions, getConfig } from './config'
import { CLOUDBASE_COLLECTIONS, DEVICE_AUTH_COLLECTIONS } from './constants'
import { createLockoutStore } from './lockoutStore'
import { getStore } from './store'
import type { DeviceAuthLifecycle, DeviceAuthStore, DeviceAuthVerification } from '../../../packages/device-auth/src'
import type { CloudbaseFunctionConfig } from './config'
import { createDeviceAuthLifecycle, createDeviceAuthVerification } from '../../../packages/device-auth/src'

/** 设备鉴权完整能力 */
type DeviceAuthApi = DeviceAuthLifecycle & DeviceAuthVerification

/** 生命周期与验签惰性单例 */
let instance: DeviceAuthApi | null = null

/** 会话校验惰性单例：只用于云开发信息端点 */
let verification: DeviceAuthVerification | null = null

/** 列出可用账号提示：只取平台已登记且启用的别名 */
async function listAccountHints(store: DeviceAuthStore, group: string): Promise<readonly string[]> {
    const rows = await store.queryDocs(CLOUDBASE_COLLECTIONS.accounts, { status: 'active' }, { limit: 50 })
    const aliases: string[] = []
    for (const row of rows) {
        const id = row['_id']
        const rowGroup = row['group']
        if (typeof id !== 'string') continue
        if (typeof rowGroup === 'string' && rowGroup !== group) continue
        aliases.push(id)
    }
    return aliases
}

/** 取得或初始化设备鉴权能力 */
function getDeviceAuth(config?: CloudbaseFunctionConfig): DeviceAuthApi {
    if (instance !== null) return instance
    const resolved = config ?? getConfig()
    // 存储走进程内共享实例：档案缓存与配额计数必须共用同一份缓存与句柄
    const store = getStore()
    const authConfig = {
        masterKeys: resolved.masterKeys,
        signatureWindowSeconds: resolved.signatureWindowSeconds,
        collections: DEVICE_AUTH_COLLECTIONS,
        lockoutStore: createLockoutStore(),
        defaultActions: defaultActions(),
        listAccountHints: (group: string): Promise<readonly string[]> => listAccountHints(store, group),
    }
    const lifecycle = createDeviceAuthLifecycle(authConfig, store)
    const verificationApi = createDeviceAuthVerification(authConfig, store, lifecycle)
    instance = { ...lifecycle, ...verificationApi }
    return instance
}

/** 取得云开发信息会话校验器：只需要会话验签，不加载签名主密钥 */
function getInfoVerification(): DeviceAuthVerification {
    if (verification !== null) return verification
    const store = getStore()
    const authConfig = {
        masterKeys: [] as readonly Buffer[],
        signatureWindowSeconds: 300,
        collections: DEVICE_AUTH_COLLECTIONS,
        lockoutStore: createLockoutStore(),
        defaultActions: ['cloudbase/*'] as readonly string[],
    }
    const lifecycle = createDeviceAuthLifecycle(authConfig, store)
    verification = createDeviceAuthVerification(authConfig, store, lifecycle)
    return verification
}

/** 生命周期方法惰性转发 */
export const pairDevice: DeviceAuthLifecycle['pairDevice'] = (...args) => getDeviceAuth().pairDevice(...args)
export const createSession: DeviceAuthLifecycle['createSession'] = (...args) => getDeviceAuth().createSession(...args)
export const refreshSession: DeviceAuthLifecycle['refreshSession'] = (...args) => getDeviceAuth().refreshSession(...args)
export const refreshSessionForClient: DeviceAuthLifecycle['refreshSessionForClient'] = (...args) => getDeviceAuth().refreshSessionForClient(...args)
export const revokeSession: DeviceAuthLifecycle['revokeSession'] = (...args) => getDeviceAuth().revokeSession(...args)
export const disableClient: DeviceAuthLifecycle['disableClient'] = (...args) => getDeviceAuth().disableClient(...args)
export const readClient: DeviceAuthLifecycle['readClient'] = (...args) => getDeviceAuth().readClient(...args)
export const listDevices: DeviceAuthLifecycle['listDevices'] = (...args) => getDeviceAuth().listDevices(...args)
export const issuePairingCode: DeviceAuthLifecycle['issuePairingCode'] = (...args) => getDeviceAuth().issuePairingCode(...args)

/** 校验方法惰性转发 */
export const verifySignatureRequest: DeviceAuthVerification['verifySignatureRequest'] = (...args) => getDeviceAuth().verifySignatureRequest(...args)
export const verifySessionRequest: DeviceAuthVerification['verifySessionRequest'] = (...args) => getDeviceAuth().verifySessionRequest(...args)

/** 校验云开发信息读取会话：只需要令牌，存储与配置统一走进程内共享实例 */
export function verifyCloudbaseInfoSession(
    sessionToken: string,
): Promise<Awaited<ReturnType<DeviceAuthVerification['verifySessionRequest']>>> {
    return getInfoVerification().verifySessionRequest({
        sessionToken,
        action: 'cloudbase/info',
        account: null,
    })
}

/** 仅供测试重置惰性单例 */
export function resetDeviceAuthForTest(): void {
    instance = null
    verification = null
}

/** 降级拦截：写操作前置校验，直接转出共享域实现，不在本层重复判断 */
export { assertNotDegraded } from '../../../packages/device-auth/src'
