/**
 * 设备鉴权端点准入适配层：把设备级 QPS、配对频次与失败锁定绑定到分布式治理原语。
 * 复用约定：固定窗口来自 lib/distributedLimit，失败锁定来自 device-auth 的 FailureLockout，
 * 错误统一使用共享域的 rateLimited；本文件只保留设备鉴权的阈值与来源 IP 解析注入。
 * 关键约束：来源 IP 只取网关注入字段，绝不读取 X-Forwarded-For；窗口与锁定全部落库，
 * 共享上限不再随实例数放大；来源 IP 缺失时按配对码摘要计数而不是共享同一个全局键，
 * 否则单个攻击者即可耗尽所有用户的配对额度；诊断只落 requestContext 键名，绝不落取值。
 */
import { CLOUDBASE_COLLECTIONS, META_IP_DIAGNOSTIC } from './constants'
import { consumeWindow } from './distributedLimit'
import { createLockoutStore } from './lockoutStore'
import { getStore } from './store'
import type { ClientRecord } from '../../../packages/device-auth/src/types'
import type { CloudbaseFunctionConfig } from './config'
import { createFailureLockout, type FailureLockout } from '../../../packages/device-auth/src'
import { LOCK_DURATION_MS } from '../../../packages/device-auth/src/constants'
import { rateLimited } from '../../../packages/device-auth/src/errors'
import {
    createRateLimiter,
    isRecord,
    resolveClientIp as resolveGatewayClientIp,
    runSideEffectDetached,
} from '../../../packages/runtime/src/middleware'

/** 设备级令牌桶：本地预检，qps 与 burst 来自设备档案 */
const clientRateLimiter = createRateLimiter({
    limited: (retryAfterSeconds: number) => rateLimited(retryAfterSeconds, '请求过于频繁，请稍后重试'),
})

/** 配对阈值：有来源 IP 时按 IP 计数，缺失时按配对码摘要计数 */
const PAIRING_LIMIT = 20
/** 单码尝试上限：配对码为 8 字符 32 表（约 40 bit 熵）且一次性，5 次足够阻断在线爆破 */
const CODE_PAIRING_LIMIT = 5
const WINDOW_MS = 10 * 60 * 1000
/** 设备级 QPS 窗口：固定 1 秒片，与档案里的 qps/burst 语义对齐 */
const QPS_WINDOW_MS = 1000

/** 配对锁定状态机：按当前存储实例构造，避免模块级单例持有已被重置的 store */
function pairingLockout(): FailureLockout {
    return createFailureLockout({
        store: createLockoutStore(),
        namespace: 'pairing',
        failureLimit: PAIRING_LIMIT,
        windowMs: WINDOW_MS,
        lockMs: LOCK_DURATION_MS,
    })
}

/** 设备级限流：本地令牌桶先挡明显超限，再落库固定窗口做跨实例硬上限 */
export async function guardClientRate(client: ClientRecord): Promise<void> {
    clientRateLimiter.take(client._id, client.qps, client.burst)
    const isAllowed = await consumeWindow(getStore(), `qps:${client._id}`, client.burst, QPS_WINDOW_MS)
    if (!isAllowed) {
        throw rateLimited(1, '请求过于频繁，请稍后重试')
    }
}

/** 诊断开关：来源 IP 缺失时只在实例内处理一次，避免每个请求刷屏与重复写库 */
let isIpDiagnosed = false

/**
 * 报告来源 IP 缺失：日志只输出键名清单，同时把同一份清单落到 cb_meta 供远程确认。
 * 用途是确定网关实际注入的字段名，据此配置 CLOUDBASE_CLIENT_IP_FIELD；不含任何取值。
 */
function reportMissingIp(event: unknown): void {
    if (isIpDiagnosed) {
        return
    }
    isIpDiagnosed = true
    const context = isRecord(event) ? event['requestContext'] : undefined
    const keys = isRecord(context) ? Object.keys(context).join(',') : '（无 requestContext）'
    console.error(`[ip-guard] 来源 IP 缺失，requestContext 键=${keys}；请据此配置 CLOUDBASE_CLIENT_IP_FIELD`)
    runSideEffectDetached('ip-diagnostic', (): Promise<void> =>
        getStore().setDoc(CLOUDBASE_COLLECTIONS.meta, META_IP_DIAGNOSTIC, {
            keys,
            observedAt: Date.now(),
        }))
}

/** 解析网关来源 IP：解析不到时输出一次诊断，便于固化字段名 */
export function resolveClientIp(event: unknown, config: CloudbaseFunctionConfig): string | null {
    const clientIp = resolveGatewayClientIp(event, config.clientIpField)
    if (clientIp === null) {
        reportMissingIp(event)
    }
    return clientIp
}

/**
 * 配对入口前置准入：锁定期内直接拒绝，否则按窗口计数，超阈值后写入锁定。
 * 有来源 IP 时按 IP 维度计数并锁定；缺失时按配对码摘要计数且不锁定——
 * 共享同一个全局键会让一次攻击耗尽所有用户的额度。
 */
export async function guardPairingAttempt(clientIp: string | null, pairingCodeDigest: string): Promise<void> {
    const key = clientIp === null ? `code:${pairingCodeDigest}` : `ip:${clientIp}`
    const limit = clientIp === null ? CODE_PAIRING_LIMIT : PAIRING_LIMIT
    const lockout = pairingLockout()
    if (clientIp !== null) {
        const state = await lockout.read(key)
        if (state.lockedUntil !== null) {
            const retryAfterSeconds = Math.max(1, Math.ceil((state.lockedUntil - Date.now()) / 1000))
            throw rateLimited(retryAfterSeconds, '请求失败次数过多，请稍后重试')
        }
    }
    const isAllowed = await consumeWindow(getStore(), `pair:${key}`, limit, WINDOW_MS)
    if (isAllowed) {
        return
    }
    if (clientIp !== null) {
        await lockout.lock(key, Date.now() + LOCK_DURATION_MS)
        throw rateLimited(Math.ceil(LOCK_DURATION_MS / 1000), '配对请求过于频繁，请稍后重试')
    }
    throw rateLimited(Math.ceil(WINDOW_MS / 1000), '配对请求过于频繁，请稍后重试')
}
