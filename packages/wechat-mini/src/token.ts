/**
 * 小程序接口调用凭据管理：access_token 的读取、刷新、并发锁、失败退避与密文存储。
 * 复用约定：令牌策略取自 wechat-mp 的 token 纯函数，错误归一取自 wechat-mp 的 WechatApiError；
 * 存储读写与令牌加解密由调用方注入，本模块不读环境变量、不绑定具体数据库或加密实现。
 * 关键约束：同一 appId 同一时刻只允许一个实例刷新，抢锁走「条件更新」而非先读后写；
 * 令牌只以密文落库，明文不出本模块；刷新失败优先降级返回旧凭据，无旧凭据才向上抛错；
 * 退避期间锁不释放，避免失败期间被高频重试打爆上游。
 */
import type { MiniWechatClient } from './client'
import { createRequestId, createTtlCache } from '../../runtime/src/middleware'
import { isTokenFresh, nextExpiresAt, refreshBackoffMs, TOKEN_LOCK_MS, WechatApiError } from '../../wechat-mp/src'

/** 进程内令牌缓存时长：只用于减少同一实例的重复读库，权威值仍在存储 */
const LOCAL_CACHE_TTL_MS = 5_000
/** 等待其他实例刷新完成的重试次数与间隔 */
const WAIT_ATTEMPTS = 3
const WAIT_INTERVAL_MS = 300
/** 存储记录形状固定字段，末次错误码只保存归一后的短码，不含上游原文 */
const RECORD_FIELDS = ['tokenCipher', 'expiresAt', 'receivedAt', 'failCount', 'lockUntil', 'lockOwner'] as const

/** 令牌存储适配器：与中间件 Store 条件原语同口径，由调用方注入具体实现 */
export interface AccessTokenStore {
    readonly get: (id: string) => Promise<Record<string, unknown> | null>
    readonly insert: (id: string, value: Record<string, unknown>) => Promise<boolean>
    readonly updateWhereLt: (id: string, field: string, value: number, patch: Record<string, unknown>) => Promise<number>
    readonly update: (id: string, patch: Record<string, unknown>) => Promise<number>
}

/** 令牌加解密编解码器：落库密文与读取解密由调用方注入 */
export interface AccessTokenCodec {
    readonly seal: (plain: string) => string
    readonly open: (cipher: string) => string
}

/** 令牌管理器配置 */
export interface AccessTokenManagerOptions {
    readonly appId: string
    readonly appSecret: string
    readonly store: AccessTokenStore
    readonly codec: AccessTokenCodec
    readonly client: MiniWechatClient
}

/** 令牌状态：对外只返回元信息，不含明文 */
export interface AccessTokenState {
    readonly expiresAt: number
    readonly stale: boolean
    readonly failCount: number
    readonly hasToken: boolean
}

/** 令牌能力 */
export interface AccessTokenManager {
    /** 取得可用 token；force 时跳过缓存强制刷新 */
    readonly get: (options?: { readonly force?: boolean }) => Promise<string>
    /** 读取令牌状态：不含明文 */
    readonly readState: () => Promise<AccessTokenState>
    /** 主动失效：保留旧密文供降级，只把到期时间归零 */
    readonly invalidate: () => Promise<void>
}

/** 缓存值：明文凭据与到期时间 */
interface CachedToken {
    readonly token: string
    readonly expiresAt: number
    readonly receivedAt: number
}

/** 令牌记录：存储中的授权可信形状 */
interface TokenRecord {
    readonly tokenCipher: string
    readonly expiresAt: number
    readonly receivedAt: number
    readonly failCount: number
    readonly lockUntil: number
    readonly lockOwner: string
}

/** 读取非负有限数：非法值按 0 处理，避免 NaN 进入新鲜度与退避判断 */
function readNumber(raw: Record<string, unknown>, field: string): number {
    const value = raw[field]
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/** 读取字符串字段 */
function readString(raw: Record<string, unknown>, field: string): string {
    const value = raw[field]
    return typeof value === 'string' ? value : ''
}

/** 收窄存储记录：缺失字段按 0 或空串补齐 */
function toRecord(raw: Record<string, unknown>): TokenRecord {
    return {
        tokenCipher: readString(raw, RECORD_FIELDS[0]),
        expiresAt: readNumber(raw, RECORD_FIELDS[1]),
        receivedAt: readNumber(raw, RECORD_FIELDS[2]),
        failCount: readNumber(raw, RECORD_FIELDS[3]),
        lockUntil: readNumber(raw, RECORD_FIELDS[4]),
        lockOwner: readString(raw, RECORD_FIELDS[5]),
    }
}

/** 记录主键：固定前缀绑定 appId，避免多应用共用同一槽位 */
function tokenRecordId(appId: string): string {
    return `wechat-mini-access-token-${appId}`
}

/** 等待指定毫秒 */
function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms)
    })
}

/** 错误码读取：只取归一后的短码，不回显上游文案 */
function readErrorCode(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
        return error.code
    }
    return 'UNKNOWN'
}

/** 读取上游有效期：非正数或非有限值回落到 7200 秒，避免刷新风暴 */
function readExpiresIn(payload: Readonly<Record<string, unknown>>): number {
    const value = payload['expires_in']
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 7_200
}

/**
 * 创建小程序令牌管理器。
 * @param options 应用凭据、存储适配器、编解码器与客户端
 * @returns 令牌获取、状态读取与失效能力
 */
export function createAccessTokenManager(options: AccessTokenManagerOptions): AccessTokenManager {
    const { appId, appSecret, store, codec, client } = options
    const recordId = tokenRecordId(appId)
    const cache = createTtlCache<CachedToken>(LOCAL_CACHE_TTL_MS)

    /** 读取存储记录 */
    async function readRecord(): Promise<TokenRecord | null> {
        const raw = await store.get(recordId)
        return raw === null ? null : toRecord(raw)
    }

    /** 解密令牌：空密文或解密失败视为无可用凭据 */
    function openToken(record: TokenRecord): string {
        if (record.tokenCipher.length === 0) return ''
        try {
            return codec.open(record.tokenCipher)
        } catch {
            return ''
        }
    }

    /** 抢刷新锁：记录不存在时先建零值，再以 lockUntil < now 条件更新 */
    async function tryLock(now: number): Promise<boolean> {
        await store.insert(recordId, {
            tokenCipher: '',
            expiresAt: 0,
            receivedAt: 0,
            failCount: 0,
            lockUntil: 0,
            lockOwner: '',
            lastErrorCode: '',
            updatedAt: now,
        })
        const updated = await store.updateWhereLt(recordId, 'lockUntil', now, {
            lockUntil: now + TOKEN_LOCK_MS,
            lockOwner: createRequestId(),
            updatedAt: now,
        })
        return updated === 1
    }

    /** 向微信请求新凭据：稳定版接口，force 时强制刷新 */
    async function requestToken(force: boolean): Promise<{ token: string; expiresIn: number }> {
        const result = await client.call({
            capability: 'token.stable',
            params: {
                grant_type: 'client_credential',
                appid: appId,
                secret: appSecret,
                force_refresh: force,
            },
        })
        const payload = result.payload ?? {}
        const token = typeof payload['access_token'] === 'string' ? payload['access_token'] : ''
        if (token.length === 0) {
            throw new WechatApiError({ code: 'WECHAT_TOKEN_MISSING', message: '接口调用凭据获取失败' })
        }
        return { token, expiresIn: readExpiresIn(payload) }
    }

    /** 保存新凭据：密文落库成功后刷新本地缓存 */
    async function saveToken(token: string, expiresIn: number): Promise<void> {
        const now = Date.now()
        const expiresAt = nextExpiresAt(expiresIn, now)
        await store.update(recordId, {
            tokenCipher: codec.seal(token),
            expiresAt,
            receivedAt: now,
            lockUntil: 0,
            lockOwner: '',
            failCount: 0,
            lastErrorCode: '',
            updatedAt: now,
        })
        cache.set(recordId, { token, expiresAt, receivedAt: now })
    }

    /** 记录刷新失败：累加失败次数并以退避时长占锁，旧密文保留供降级 */
    async function markFailure(record: TokenRecord | null, error: unknown): Promise<void> {
        const now = Date.now()
        const failCount = (record?.failCount ?? 0) + 1
        await store.update(recordId, {
            failCount,
            lastErrorCode: readErrorCode(error),
            lockUntil: now + refreshBackoffMs(failCount),
            lockOwner: '',
            updatedAt: now,
        })
        cache.expire(recordId)
    }

    /** 抢到锁后刷新：失败记录退避并优先返回旧凭据 */
    async function refreshWithLock(record: TokenRecord | null, force: boolean): Promise<string> {
        try {
            const fresh = await requestToken(force)
            await saveToken(fresh.token, fresh.expiresIn)
            return fresh.token
        } catch (error) {
            await markFailure(record, error)
            const stale = record === null ? '' : openToken(record)
            if (stale.length > 0) return stale
            throw error
        }
    }

    /** 未抢到锁时轮询等待其他实例写入的新值，最终返回旧值供降级 */
    async function waitForFreshToken(since: number): Promise<string | null> {
        let record: TokenRecord | null = null
        for (let attempt = 0; attempt < WAIT_ATTEMPTS; attempt += 1) {
            await sleep(WAIT_INTERVAL_MS)
            record = await readRecord()
            if (record !== null && record.receivedAt > since && isTokenFresh(record.expiresAt, Date.now())) {
                const token = openToken(record)
                if (token.length > 0) return token
            }
        }
        return record === null ? null : openToken(record)
    }

    /** 取得凭据：读缓存 → 读库判新 → 抢锁刷新 → 等待/降级 */
    async function getToken(force: boolean): Promise<string> {
        const now = Date.now()
        if (!force) {
            const cached = cache.read(recordId).fresh
            if (cached !== null && isTokenFresh(cached.expiresAt, now)) return cached.token
        }

        const record = await readRecord()
        if (record !== null && !force && isTokenFresh(record.expiresAt, now)) {
            const token = openToken(record)
            if (token.length > 0) {
                cache.set(recordId, { token, expiresAt: record.expiresAt, receivedAt: record.receivedAt })
                return token
            }
        }

        if (await tryLock(now)) {
            return refreshWithLock(record, force)
        }
        const waited = await waitForFreshToken(now)
        if (waited !== null && waited.length > 0) return waited
        throw new WechatApiError({
            code: 'WECHAT_TOKEN_BUSY',
            message: '接口调用凭据刷新中，请稍后重试',
            retryable: true,
            kind: 'network',
        })
    }

    /** 读取令牌状态：只返回元信息，不含明文 */
    async function readState(): Promise<AccessTokenState> {
        const record = await readRecord()
        if (record === null) {
            return { expiresAt: 0, stale: true, failCount: 0, hasToken: false }
        }
        return {
            expiresAt: record.expiresAt,
            stale: !isTokenFresh(record.expiresAt, Date.now()),
            failCount: record.failCount,
            hasToken: record.tokenCipher.length > 0,
        }
    }

    /** 主动使令牌失效：本地缓存清空，到期时间归零，保留密文供降级 */
    async function invalidate(): Promise<void> {
        cache.invalidate(recordId)
        await store.update(recordId, { expiresAt: 0, updatedAt: Date.now() })
    }

    return {
        get: (request?: { readonly force?: boolean }): Promise<string> => getToken(request?.force === true),
        readState,
        invalidate,
    }
}
