/**
 * 公众号 IP 访问控制适配层：把业务阈值、集合、错误与文案注入通用 IP 闸门。
 * 复用约定：判定状态机、滑动窗口、名单缓存与 CRUD 全部复用 middleware 的 createIpGuard；
 * 本文件只构造闸门实例并提供鉴权失败闸门与管理端名单能力，入口守卫由 middleware 的
 * createIpGuardHttpGuard 包装该实例后直接注册，本文件不再导出守卫本身。
 * 关键约束：来源只取网关注入字段，绝不读取 X-Forwarded-For / X-Real-IP；名单只存摘要不存明文；
 * 自动封禁最长 24 小时，手动封禁默认 7 天且 TTL 与 blockedUntil 对齐。
 */
import {
    COLLECTIONS,
    HARD_BLOCK_PAIRING_MS,
    HARD_BLOCK_REPEAT3_MS,
    HARD_BLOCK_REPEAT5_MS,
    HARD_BLOCK_SCAN_MS,
    HARD_BLOCK_SIGNATURE_MS,
    HARD_PAIRING_LIMIT,
    HARD_SIGNATURE_LIMIT,
    IP_HASH_PREFIX,
    LONG_WINDOW_MS,
    MANUAL_BLOCK_MS,
    NAME_CACHE_TTL_MS,
    REPEAT_WINDOW_MS,
    SCAN_LIMIT,
    SHORT_WINDOW_MS,
    SOFT_BLOCK_LONG_MS,
    SOFT_BLOCK_SHORT_MS,
    SOFT_LONG_LIMIT,
    SOFT_SHORT_LIMIT,
} from './constants'
import { ipBlocked, rateLimited } from './errors'
import { MSG } from './messageTexts'
import { getDoc, queryDocs, removeDoc, setDoc } from './repository'
import type { AuthFailureKind, NameEntryDescriptor } from '../types'
import { createIpGuard } from '../../../packages/runtime/src/middleware'
import { sha256Hex } from '../../../packages/wechat-auth/src/crypto'

/** 通用闸门实例：聚合本函数的阈值、集合与错误体系，供入口守卫与业务能力共用 */
export const ipGuard = createIpGuard({
    store: {
        get: (id) => getDoc(COLLECTIONS.ipGuard, id),
        set: (id, value) => setDoc(COLLECTIONS.ipGuard, id, value),
        remove: (id) => removeDoc(COLLECTIONS.ipGuard, id),
        query: (condition, options) => queryDocs(COLLECTIONS.ipGuard, condition, options),
    },
    errors: {
        blocked: (seconds) => ipBlocked(seconds),
        limited: (seconds, message) => rateLimited(seconds, message),
        invalidIp: () => new Error(MSG.common.ipInvalid),
    },
    reasons: {
        scan: MSG.ipGuard.scan,
        shortBurst: MSG.ipGuard.shortBurst,
        longBurst: MSG.ipGuard.longBurst,
        rateLimited: MSG.ipGuard.rateLimited,
        pairingAbuse: MSG.ipGuard.pairingAbuse,
        signatureAbuse: MSG.ipGuard.signatureAbuse,
    },
    thresholds: {
        shortWindowMs: SHORT_WINDOW_MS,
        longWindowMs: LONG_WINDOW_MS,
        repeatWindowMs: REPEAT_WINDOW_MS,
        scanLimit: SCAN_LIMIT,
        softShortLimit: SOFT_SHORT_LIMIT,
        softLongLimit: SOFT_LONG_LIMIT,
        hardSignatureLimit: HARD_SIGNATURE_LIMIT,
        hardPairingLimit: HARD_PAIRING_LIMIT,
        hardBlockScanMs: HARD_BLOCK_SCAN_MS,
        softBlockShortMs: SOFT_BLOCK_SHORT_MS,
        softBlockLongMs: SOFT_BLOCK_LONG_MS,
        hardBlockSignatureMs: HARD_BLOCK_SIGNATURE_MS,
        hardBlockPairingMs: HARD_BLOCK_PAIRING_MS,
        hardBlockRepeat3Ms: HARD_BLOCK_REPEAT3_MS,
        hardBlockRepeat5Ms: HARD_BLOCK_REPEAT5_MS,
        manualBlockMs: MANUAL_BLOCK_MS,
        cacheTtlMs: NAME_CACHE_TTL_MS,
        hashPrefix: IP_HASH_PREFIX,
    },
    hash: sha256Hex,
})

/** 仅供测试重置实例内状态与名单缓存 */
export const resetIpGuard: () => void = ipGuard.reset

/** 计算 IP 摘要：带命名空间前缀，只存摘要不存明文 */
export const hashIp: (ip: string) => string = ipGuard.hashIp

/** 名单变更后失效缓存，让变更在下一个请求即可见 */
export const invalidateNameCache: (ipHash: string) => void = ipGuard.invalidateNameCache

/** 该 IP 是否在 allow 白名单（长期有效，优先级最高） */
export const isAllowListed: (ipHash: string) => Promise<boolean> = ipGuard.isAllowListed

/** 鉴权失败后闸门：命中黑名单或达到硬封阈值时抛 403 IP_BLOCKED */
export const guardAfterAuthFailure: (ip: string | null, kind: AuthFailureKind) => Promise<void> = ipGuard.guardAfterAuthFailure

/** 管理端加入名单：明文 IP 入参，服务端哈希后定位 */
export const addNameEntry: (rawIp: string, level: 'allow' | 'block', durationSeconds: number | null, reason: string) => Promise<void> = ipGuard.addNameEntry

/** 管理端移除名单：返回是否确实删除了记录 */
export const removeNameEntry: (rawIp: string) => Promise<boolean> = ipGuard.removeNameEntry

/** 列出封禁与白名单：按 level 过滤，limit + cursor 分页 */
export const listNameEntries: (level: 'allow' | 'block', limit: number, cursor: number | null) => Promise<readonly NameEntryDescriptor[]> = ipGuard.listNameEntries
