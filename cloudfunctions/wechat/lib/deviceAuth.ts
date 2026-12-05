/**
 * 公众号函数设备会话校验装配：复用共享 device-auth 域，只启用会话验证能力。
 * 复用约定：集合名取 SHARED_COLLECTIONS，与 cloudbase 函数共用同一份会话与设备档案；
 * 配置中的 masterKeys 为空——公众号函数不签发配对码与签名凭据，只校验 cloudbase 签发的会话令牌。
 * 关键约束：会话令牌与客户端密钥不写入作用域；默认动作沿用 cloudbase/*，避免存量设备批量改授权。
 */
import { createDeviceAuthLockoutStore, createDeviceAuthStore } from './device-auth-store'
import type { DeviceAuthVerification } from '../../../packages/device-auth/src'
import { createDeviceAuthLifecycle, createDeviceAuthVerification } from '../../../packages/device-auth/src'
import { SHARED_COLLECTIONS } from '../../../packages/runtime/src/shared/collections'

/** 会话校验单例：只做令牌校验，不加载签名主密钥 */
let verification: DeviceAuthVerification | null = null

/** 取得会话校验器：惰性装配，避免导入模块时访问数据库 */
function getVerification(): DeviceAuthVerification {
    if (verification !== null) return verification
    const config = {
        masterKeys: [] as readonly Buffer[],
        signatureWindowSeconds: 300,
        collections: SHARED_COLLECTIONS,
        lockoutStore: createDeviceAuthLockoutStore(),
        defaultActions: ['cloudbase/*'] as readonly string[],
    }
    const store = createDeviceAuthStore()
    verification = createDeviceAuthVerification(config, store, createDeviceAuthLifecycle(config, store))
    return verification
}

/** 校验设备会话令牌：动作名与账号归属由调用方指定，结果只含授权上下文 */
export const verifyDeviceSession = (
    sessionToken: string,
    action: string,
    account: string | null,
): Promise<Awaited<ReturnType<DeviceAuthVerification['verifySessionRequest']>>> =>
    getVerification().verifySessionRequest({ sessionToken, action, account })

/** 仅供测试重置惰性实例 */
export function resetDeviceAuthForTest(): void {
    verification = null
}
