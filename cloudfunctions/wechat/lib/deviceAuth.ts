/**
 * 设备鉴权接入适配：公众号函数只消费独立 device-auth 域的会话校验能力。
 * 复用约定：本文件只做依赖装配与方法转发，不实现配对、会话或验签；公众号业务端点不暴露任何设备生命周期接口。
 * 关键约束：配置与数据库句柄惰性初始化，导入模块时不读取环境变量；设备端点已迁至独立 device-auth 云函数。
 */
import { getConfig } from './config'
import { getClient, getDoc, invalidateClientCache, queryDocs, setDoc, updateDoc, updateWhere } from './repository'
import { SHARED_COLLECTIONS } from '../../../packages/runtime/src/shared/collections'
import { createDeviceAuthLifecycle, createDeviceAuthVerification, type DeviceAuthStore, type DeviceAuthVerification } from '../../../packages/wechat-auth/src'

/** 构造公众号函数所需的最小存储适配器 */
function createStore(): DeviceAuthStore {
    return {
        getDoc,
        queryDocs,
        setDoc,
        insertDoc: (): Promise<boolean> => Promise.resolve(false),
        updateDoc,
        updateWhere,
        getClient,
        invalidateClientCache,
    }
}

/** 校验器惰性单例 */
let verification: DeviceAuthVerification | null = null

/** 取得会话校验器 */
function getVerification(): DeviceAuthVerification {
    if (verification !== null) return verification
    const config = {
        get masterKeys(): readonly Buffer[] {
            return getConfig().masterKeys
        },
        get signatureWindowSeconds(): number {
            return getConfig().signatureWindowSeconds
        },
        collections: SHARED_COLLECTIONS,
    }
    const store = createStore()
    const lifecycle = createDeviceAuthLifecycle(config, store)
    verification = createDeviceAuthVerification(config, store, lifecycle)
    return verification
}

/** 会话校验入口：公众号业务端点只按 Bearer 令牌校验 */
export const verifySessionRequest: DeviceAuthVerification['verifySessionRequest'] = (...args) => getVerification().verifySessionRequest(...args)

/** 仅供测试重置惰性单例 */
export function resetDeviceAuthForTest(): void {
    verification = null
}
