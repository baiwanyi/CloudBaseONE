/**
 * access_token 集中管理：进程内缓存、singleflight、先抢刷新权再调微信。
 * 复用约定：内存缓存 → singleflight → 读库 → CAS 抢权 → 调微信，顺序与文档 5.3.3 的伪码一致；
 * 换取模式由 WECHAT_TOKEN_MODE 决定（stable 调 /cgi-bin/stable_token）；刷新权释放与失效回写的
 * 失败降级统一走 cloudbase/middleware 的副作用安全执行工具。
 * 关键约束：**调用微信换取 Token 只能经由 CAS 抢到刷新权之后到达**——每调用一次就签发新值并使旧值
 * 立即失效，若两个实例都先调微信再写库，先签发的那一个此刻已作废，写库顺序管不到微信侧。
 */
import { getConfig } from './config'
import { COLLECTIONS, WAIT_POLL_INTERVAL_MS, WAIT_TIMEOUT_MS } from './constants'
import { UPSTREAM_ENDPOINTS } from './endpoints'
import { ProxyError, internalError } from './errors'
import { MSG } from './messageTexts'
import { getDoc, insertDoc, setDoc, updateDoc, updateWhere } from './repository'
import { readErrcode } from './upstream'
import type { AccountRecord, CachedToken, TokenGrant, TokenRecord } from '../types'
import { runSideEffectSafely } from '../../../packages/runtime/src/middleware'
import { decryptSecret, randomHex } from '../../../packages/wechat-auth/src/crypto'

/** 实例标识：写入 refreshedBy，用于排查是谁持有的刷新权 */
const INSTANCE_ID = randomHex(4)

const tokenCache = new Map<string, CachedToken>()
const inflight = new Map<string, Promise<string>>()

/** 仅供测试清空进程内状态 */
export function resetTokenCache(): void {
    tokenCache.clear()
    inflight.clear()
}

/** Token 是否仍在可用窗口内（提前刷新窗口之外） */
function isUsable(record: TokenRecord): boolean {
    return record.accessToken !== '' && record.expiresAt > Date.now() + getConfig().wechatTokenEarlyRefreshSeconds * 1000
}

/** 收窄 Token 记录：缺失字段按「无有效 Token」处理 */
function toTokenRecord(raw: Record<string, unknown>, appId: string): TokenRecord {
    const accessToken = raw['accessToken']
    const expiresAt = raw['expiresAt']
    const version = raw['version']
    const refreshTokenAt = raw['refreshTokenAt']
    const refreshedBy = raw['refreshedBy']
    return {
        _id: appId,
        accessToken: typeof accessToken === 'string' ? accessToken : '',
        expiresAt: typeof expiresAt === 'number' ? expiresAt : 0,
        version: typeof version === 'number' ? version : 0,
        refreshTokenAt: typeof refreshTokenAt === 'number' ? refreshTokenAt : null,
        refreshedBy: typeof refreshedBy === 'string' ? refreshedBy : null,
        updatedAt: Date.now(),
    }
}

/** 读 Token 记录：不存在则插入初始记录（并发插入的冲突按忽略处理，随后重读拿版本号） */
async function readTokenRecord(appId: string): Promise<TokenRecord> {
    const existing = await getDoc(COLLECTIONS.tokens, appId)
    if (existing !== null) {
        return toTokenRecord(existing, appId)
    }
    await insertDoc(COLLECTIONS.tokens, appId, {
        accessToken: '',
        expiresAt: 0,
        version: 0,
        refreshTokenAt: null,
        refreshedBy: null,
        updatedAt: Date.now(),
    })
    const created = await getDoc(COLLECTIONS.tokens, appId)
    if (created === null) {
        throw internalError(MSG.token.recordCreateFailed)
    }
    return toTokenRecord(created, appId)
}

/**
 * 取 access_token：命中缓存直接返回，否则并发请求共享同一个 Promise，
 * 避免同一实例内对同一账号同时发起多次刷新。
 */
export async function getToken(account: AccountRecord): Promise<string> {
    const appId = account.appid
    const cached = tokenCache.get(appId)
    if (cached !== undefined && cached.expiresAt > Date.now() + getConfig().wechatTokenEarlyRefreshSeconds * 1000) {
        return cached.accessToken
    }
    const running = inflight.get(appId)
    if (running !== undefined) {
        return running
    }
    const task = loadToken(account)
    inflight.set(appId, task)
    try {
        return await task
    } finally {
        inflight.delete(appId)
    }
}

/** 加载 Token：库内有效则回填缓存，否则进入抢权刷新 */
async function loadToken(account: AccountRecord): Promise<string> {
    const record = await readTokenRecord(account.appid)
    if (isUsable(record)) {
        tokenCache.set(account.appid, { accessToken: record.accessToken, expiresAt: record.expiresAt })
        return record.accessToken
    }
    return refreshWithLock(account, record)
}

/**
 * 抢刷新权后刷新。
 * 抢不到则等他人结果；持有者超过刷新权时效仍未完成（进程被杀），回到抢权流程重新接管。
 * 两轮仍不成功即抛 TOKEN_REFRESH_BUSY（retryable，且不扣配额）。
 */
async function refreshWithLock(account: AccountRecord, initial: TokenRecord): Promise<string> {
    let record = initial
    for (let round = 0; round < 2; round += 1) {
        const lockTimeout = getConfig().refreshLockTimeoutMs
        // 已有请求持有未超时的刷新权时先等待，不在时效内重复抢锁
        if (record.refreshTokenAt !== null && Date.now() - record.refreshTokenAt <= lockTimeout) {
            const waited = await waitForRefresh(account.appid)
            if (waited !== null) return waited
            record = await readTokenRecord(account.appid)
            if (isUsable(record)) {
                tokenCache.set(account.appid, { accessToken: record.accessToken, expiresAt: record.expiresAt })
                return record.accessToken
            }
            continue
        }
        // CAS 条件带上旧刷新权标记：锁在读取后发生变化即放弃，避免两个实例同时换取 Token
        const isClaimed = await updateWhere(
            COLLECTIONS.tokens,
            { _id: account.appid, version: record.version, refreshTokenAt: record.refreshTokenAt },
            {
                refreshTokenAt: Date.now(),
                refreshedBy: INSTANCE_ID,
                version: record.version + 1,
            },
        )
        if (isClaimed === 1) {
            return exchangeAndPersist(account, record.version + 1)
        }
        const waited = await waitForRefresh(account.appid)
        if (waited !== null) {
            return waited
        }
        record = await readTokenRecord(account.appid)
        if (isUsable(record)) {
            tokenCache.set(account.appid, { accessToken: record.accessToken, expiresAt: record.expiresAt })
            return record.accessToken
        }
    }
    throw new ProxyError({
        code: 'TOKEN_REFRESH_BUSY',
        message: MSG.token.refreshBusy,
        retryable: true,
        kind: 'upstream',
    })
}

/**
 * 等待他人刷新结果：每 100ms 重读一次，最多 5 秒。
 * 读到有效 Token 立即采用；发现刷新权已超时（持有者已死）则提前返回 null 触发重新抢权。
 */
async function waitForRefresh(appId: string): Promise<string | null> {
    const deadline = Date.now() + WAIT_TIMEOUT_MS
    const lockTimeout = getConfig().refreshLockTimeoutMs
    while (Date.now() < deadline) {
        await new Promise<void>((resolve) => {
            setTimeout(resolve, WAIT_POLL_INTERVAL_MS)
        })
        const record = await readTokenRecord(appId)
        if (isUsable(record)) {
            tokenCache.set(appId, { accessToken: record.accessToken, expiresAt: record.expiresAt })
            return record.accessToken
        }
        if (record.refreshTokenAt !== null && Date.now() - record.refreshTokenAt > lockTimeout) {
            return null
        }
    }
    return null
}

/** 已抢到刷新权：调微信换 Token 并回写；失败必须释放刷新权 */
async function exchangeAndPersist(account: AccountRecord, claimedVersion: number): Promise<string> {
    try {
        const grant = await exchangeToken(account)
        const expiresAt = Date.now() + grant.expiresIn * 1000
        const nextVersion = claimedVersion + 1
        await setDoc(COLLECTIONS.tokens, account.appid, {
            accessToken: grant.accessToken,
            expiresAt,
            version: nextVersion,
            refreshTokenAt: null,
            refreshedBy: null,
            updatedAt: Date.now(),
        })
        tokenCache.set(account.appid, { accessToken: grant.accessToken, expiresAt })
        return grant.accessToken
    } catch (error) {
        await runSideEffectSafely(MSG.token.releaseLock, async () => {
            await updateDoc(COLLECTIONS.tokens, account.appid, { refreshTokenAt: null, refreshedBy: null })
        })
        throw error
    }
}

/** 收窄换 Token 的响应：成功必须有非空 access_token */
function parseTokenPayload(raw: unknown): TokenGrant | null {
    if (typeof raw !== 'object' || raw === null) {
        return null
    }
    const accessToken = (raw as { access_token?: unknown }).access_token
    const expiresIn = (raw as { expires_in?: unknown }).expires_in
    if (typeof accessToken !== 'string' || accessToken.length === 0) {
        return null
    }
    const safeExpiresIn = typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 7200
    return { accessToken, expiresIn: safeExpiresIn }
}

/**
 * 调用微信换取 Token。这里是全仓唯一直接访问 Token 端点的位置，
 * 必须只由 exchangeAndPersist 调用（即已抢到刷新权之后）。
 */
async function exchangeToken(account: AccountRecord): Promise<TokenGrant> {
    const config = getConfig()
    let secret: string
    try {
        secret = decryptSecret(account.secretCipher, config.masterKeys)
    } catch (error) {
        if (error instanceof Error) {
            throw new ProxyError({
                code: 'CREDENTIAL_INVALID',
                message: MSG.token.secretUndecryptable,
                kind: 'internal',
            })
        }
        throw error
    }

    const isStable = config.wechatTokenMode === 'stable'
    const url = isStable
        ? `${config.wechatApiOrigin}${UPSTREAM_ENDPOINTS.stableToken}`
        : `${config.wechatApiOrigin}${UPSTREAM_ENDPOINTS.token}?grant_type=client_credential&appid=${encodeURIComponent(account.appid)}&secret=${encodeURIComponent(secret)}`
    const requestInit: RequestInit = isStable
        ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                  grant_type: 'client_credential',
                  appid: account.appid,
                  secret,
                  force_refresh: false,
              }),
              signal: AbortSignal.timeout(config.timeoutMs),
          }
        : { method: 'GET', signal: AbortSignal.timeout(config.timeoutMs) }

    let payload: unknown
    try {
        const response = await fetch(url, requestInit)
        payload = await response.json()
    } catch (error) {
        if (error instanceof Error) {
            throw new ProxyError({
                code: 'UPSTREAM_UNAVAILABLE',
                message: MSG.token.fetchFailed,
                retryable: true,
                kind: 'network',
            })
        }
        throw error
    }

    const grant = parseTokenPayload(payload)
    if (grant !== null) {
        return grant
    }
    const errcode = readErrcode(payload, null)
    if (errcode === 40164 || errcode === 40125 || errcode === 40013 || errcode === 40001) {
        throw new ProxyError({
            code: 'CREDENTIAL_INVALID',
            message: errcode === 40164 ? MSG.token.ipNotWhitelisted : MSG.token.credentialInvalid,
            errcode,
            kind: 'upstream',
        })
    }
    throw new ProxyError({
        code: 'UPSTREAM_UNAVAILABLE',
        message: MSG.token.noUsableToken,
        errcode,
        retryable: true,
        kind: 'upstream',
    })
}

/**
 * 作废 Token 缓存：收到 40001 / 40014 / 42001 时调用。
 * 同时把库内 expiresAt 置 0，让其它实例也重新取——本实例缓存清掉但库内仍有效的话，
 * 下一次读库会把刚被顶掉的旧值又回填进内存。
 */
export async function invalidateToken(appId: string, failedToken: string): Promise<void> {
    tokenCache.delete(appId)
    await runSideEffectSafely(MSG.token.invalidateWriteback, async () => {
        await updateWhere(
            COLLECTIONS.tokens,
            { _id: appId, accessToken: failedToken },
            { expiresAt: 0, updatedAt: Date.now() },
        )
    })
}

/** 当前实例标识：供日志与排查展示刷新权持有者 */
export function getInstanceId(): string {
    return INSTANCE_ID
}
