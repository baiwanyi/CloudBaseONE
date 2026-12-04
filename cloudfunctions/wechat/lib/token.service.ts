/**
 * 接口调用凭据服务：access_token 与 jsapi_ticket 的读取、刷新、并发锁与失败退避。
 * 复用约定：令牌策略（新鲜度、退避、失效码）取自 wechat-mp；存储与加解密取自本函数 lib。
 * 关键约束：同一账号同一时刻只允许一个实例刷新，抢锁走「条件更新」而非先读后写；
 * 刷新失败优先降级返回旧凭据，无旧凭据才向上抛错；令牌明文不出本模块、不进响应与日志。
 */
import { markAccountVerified, type AccountRecord } from './account.service'
import { getConfig } from './config'
import { TOKEN_KINDS, WECHAT_COLLECTIONS, type TokenKind } from './constants'
import { MESSAGES } from './messages'
import { readDocNumber, readDocString } from './record-fields'
import { WechatRequestError } from './response'
import { getSecretBox } from './secret-box'
import { getStore } from './store'
import { createRequestId, createTtlCache } from '../../../packages/runtime/src/middleware'
import {
    createWechatClient,
    isTokenFresh,
    isTokenInvalidCode,
    nextExpiresAt,
    refreshBackoffMs,
    TOKEN_LOCK_MS,
    WechatApiError,
    type WechatClient,
} from '../../../packages/wechat-mp/src'

/** 进程内令牌缓存时长：只用于减少同一实例的重复读库，权威值仍在数据库 */
const LOCAL_CACHE_TTL_MS = 5_000

/** 等待其他实例刷新完成的重试次数与间隔 */
const WAIT_ATTEMPTS = 3
const WAIT_INTERVAL_MS = 300

/** 缓存值：明文凭据与到期时间 */
interface CachedToken {
    readonly token: string
    readonly expiresAt: number
    readonly receivedAt: number
}

/** 令牌文档 */
interface TokenDoc {
    readonly appid: string
    readonly kind: TokenKind
    readonly tokenCipher: string
    readonly expiresAt: number
    readonly receivedAt: number
    readonly failCount: number
}

/** 令牌元信息：对外只返回状态，不含明文 */
export interface TokenState {
    readonly appid: string
    readonly kind: TokenKind
    readonly expiresAt: number
    readonly stale: boolean
    readonly failCount: number
    readonly hasToken: boolean
}

/** 进程内缓存 */
const tokenCache = createTtlCache<CachedToken>(LOCAL_CACHE_TTL_MS)

/** 微信客户端单例 */
let sharedClient: WechatClient | null = null

/** 取微信客户端：域名与超时来自配置 */
export function getWechatClient(): WechatClient {
    if (sharedClient === null) {
        const config = getConfig()
        sharedClient = createWechatClient({ baseUrl: config.apiBaseUrl, timeoutMs: config.requestTimeoutMs })
    }
    return sharedClient
}

/** 仅供测试重置客户端与缓存 */
export function resetTokenServiceForTest(): void {
    sharedClient = null
    tokenCache.clear()
}

/** 令牌文档标识：平台限制文档 ID 不含冒号，用下划线拼接 */
function tokenDocId(appid: string, kind: TokenKind): string {
    return `${appid}_${kind}`
}

/** 文档转令牌记录：非法形状返回 null */
function toTokenDoc(raw: Record<string, unknown>): TokenDoc | null {
    const appid = readDocString(raw, 'appid')
    const kind = raw['kind']
    if (appid.length === 0 || (kind !== TOKEN_KINDS.accessToken && kind !== TOKEN_KINDS.jsapiTicket)) return null
    return {
        appid,
        kind,
        tokenCipher: readDocString(raw, 'tokenCipher'),
        expiresAt: readDocNumber(raw, 'expiresAt'),
        receivedAt: readDocNumber(raw, 'receivedAt'),
        failCount: readDocNumber(raw, 'failCount'),
    }
}

/** 读令牌记录 */
async function readTokenDoc(docId: string): Promise<TokenDoc | null> {
    const raw = await getStore().getDoc(WECHAT_COLLECTIONS.tokens, docId)
    return raw === null ? null : toTokenDoc(raw)
}

/** 解密令牌：空密文视为无可用凭据 */
function openToken(record: TokenDoc): string {
    if (record.tokenCipher.length === 0) return ''
    try {
        return getSecretBox().open(record.tokenCipher)
    } catch {
        return ''
    }
}

/** 等待指定毫秒 */
function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms)
    })
}

/** 抢刷新锁：文档不存在时先建零值，再以 lockUntil < now 条件更新 */
async function tryLock(docId: string, account: AccountRecord, kind: TokenKind, owner: string, now: number): Promise<boolean> {
    const store = getStore()
    await store.insertDoc(WECHAT_COLLECTIONS.tokens, docId, {
        appid: account.appid,
        kind,
        tokenCipher: '',
        expiresAt: 0,
        receivedAt: 0,
        lockUntil: 0,
        lockOwner: '',
        failCount: 0,
        lastErrorCode: '',
        updatedAt: now,
    })
    const updated = await store.updateWhereLt(WECHAT_COLLECTIONS.tokens, docId, 'lockUntil', now, {
        lockUntil: now + TOKEN_LOCK_MS,
        lockOwner: owner,
        updatedAt: now,
    })
    return updated === 1
}

/** 读取上游有效期：非正数或非有限值回落到默认 7200 秒，避免刷新风暴 */
function readExpiresIn(payload: Readonly<Record<string, unknown>>): number {
    const value = payload['expires_in']
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 7_200
}

/** 向上游请求新凭据：凭据类型决定接口与参数 */
async function requestToken(account: AccountRecord, kind: TokenKind, force: boolean): Promise<{ token: string; expiresIn: number }> {
    const client = getWechatClient()
    if (kind === TOKEN_KINDS.accessToken) {
        const capability = getConfig().tokenMode === 'stable' ? 'token.stable' : 'token.normal'
        const result = await client.call({
            capability,
            params: {
                grant_type: 'client_credential',
                appid: account.appid,
                secret: account.appSecret,
                ...(capability === 'token.stable' ? { force_refresh: force } : {}),
            },
        })
        const payload = result.payload ?? {}
        const token = typeof payload['access_token'] === 'string' ? payload['access_token'] : ''
        const expiresIn = readExpiresIn(payload)
        if (token.length === 0) {
            throw new WechatApiError({ code: 'WECHAT_TOKEN_MISSING', message: MESSAGES.tokenUnavailable })
        }
        return { token, expiresIn }
    }
    const accessToken = await getAccessToken(account)
    const result = await client.call({ capability: 'ticket.jsapi', accessToken, params: { type: 'jsapi' } })
    const payload = result.payload ?? {}
    const ticket = typeof payload['ticket'] === 'string' ? payload['ticket'] : ''
    const expiresIn = readExpiresIn(payload)
    if (ticket.length === 0) {
        throw new WechatApiError({ code: 'WECHAT_TOKEN_MISSING', message: MESSAGES.tokenUnavailable })
    }
    return { token: ticket, expiresIn }
}

/** 保存新凭据：写库成功后刷新本地缓存 */
async function saveToken(docId: string, token: string, expiresIn: number): Promise<void> {
    const now = Date.now()
    const expiresAt = nextExpiresAt(expiresIn, now)
    await getStore().updateDoc(WECHAT_COLLECTIONS.tokens, docId, {
        tokenCipher: getSecretBox().seal(token),
        expiresAt,
        receivedAt: now,
        lockUntil: 0,
        lockOwner: '',
        failCount: 0,
        lastErrorCode: '',
        updatedAt: now,
    })
    tokenCache.set(docId, { token, expiresAt, receivedAt: now })
}

/** 记录刷新失败：累加失败次数并设置退避，释放锁 */
async function markFailure(docId: string, record: TokenDoc | null, error: unknown): Promise<void> {
    const failCount = (record?.failCount ?? 0) + 1
    const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'UNKNOWN'
    await getStore().updateDoc(WECHAT_COLLECTIONS.tokens, docId, {
        failCount,
        lastErrorCode: code,
        lockUntil: Date.now() + refreshBackoffMs(failCount),
        lockOwner: '',
        updatedAt: Date.now(),
    })
    tokenCache.expire(docId)
}

/** 阶段一：读取实例内缓存的新鲜凭据，force 时跳过 */
function readCachedToken(docId: string, now: number, force: boolean): CachedToken | null {
    if (force) return null
    const cached = tokenCache.read(docId).fresh
    return cached !== null && isTokenFresh(cached.expiresAt, now) ? cached : null
}

/** 阶段二：抢到锁后刷新凭据，失败时记录退避并降级返回旧值 */
async function refreshWithLock(
    account: AccountRecord,
    kind: TokenKind,
    docId: string,
    record: TokenDoc | null,
    force: boolean,
): Promise<string> {
    try {
        const fresh = await requestToken(account, kind, force)
        await saveToken(docId, fresh.token, fresh.expiresIn)
        return fresh.token
    } catch (error) {
        await markFailure(docId, record, error)
        const stale = record === null ? '' : openToken(record)
        if (stale.length > 0) return stale
        throw error
    }
}

/** 阶段三：未抢到锁时轮询等待其他实例写入的新值，最终返回旧值供降级 */
async function waitForFreshToken(docId: string, since: number): Promise<string | null> {
    let record: TokenDoc | null = null
    for (let attempt = 0; attempt < WAIT_ATTEMPTS; attempt += 1) {
        await sleep(WAIT_INTERVAL_MS)
        record = await readTokenDoc(docId)
        if (record !== null && record.receivedAt > since && isTokenFresh(record.expiresAt, Date.now())) {
            const token = openToken(record)
            if (token.length > 0) return token
        }
    }
    return record === null ? null : openToken(record)
}

/**
 * 取得凭据：读缓存 → 读库判新 → 抢锁刷新 → 等待/降级。
 * 抢锁失败时短暂轮询新值，最终仍无新值则降级返回旧凭据。
 */
async function getToken(account: AccountRecord, kind: TokenKind, force: boolean): Promise<string> {
    const docId = tokenDocId(account.appid, kind)
    const now = Date.now()
    const cached = readCachedToken(docId, now, force)
    if (cached !== null) return cached.token

    const record = await readTokenDoc(docId)
    if (record !== null && !force && isTokenFresh(record.expiresAt, now)) {
        const token = openToken(record)
        if (token.length > 0) {
            tokenCache.set(docId, { token, expiresAt: record.expiresAt, receivedAt: record.receivedAt })
            return token
        }
    }

    if (await tryLock(docId, account, kind, createRequestId(), now)) {
        return refreshWithLock(account, kind, docId, record, force)
    }
    const waited = await waitForFreshToken(docId, now)
    if (waited !== null && waited.length > 0) return waited
    throw new WechatRequestError(503, 'TOKEN_BUSY', MESSAGES.tokenUnavailable, true, 1)
}

/** 取得 access_token */
export function getAccessToken(account: AccountRecord, options: { readonly force?: boolean } = {}): Promise<string> {
    return getToken(account, TOKEN_KINDS.accessToken, options.force === true)
}

/** 取得 jsapi_ticket */
export function getJsapiTicket(account: AccountRecord, options: { readonly force?: boolean } = {}): Promise<string> {
    return getToken(account, TOKEN_KINDS.jsapiTicket, options.force === true)
}

/** 读取令牌状态：只返回元信息，不含明文 */
export async function readTokenState(account: AccountRecord, kind: TokenKind): Promise<TokenState> {
    const record = await readTokenDoc(tokenDocId(account.appid, kind))
    if (record === null) {
        return { appid: account.appid, kind, expiresAt: 0, stale: true, failCount: 0, hasToken: false }
    }
    return {
        appid: account.appid,
        kind,
        expiresAt: record.expiresAt,
        stale: !isTokenFresh(record.expiresAt, Date.now()),
        failCount: record.failCount,
        hasToken: record.tokenCipher.length > 0,
    }
}

/** 主动使令牌失效：保留旧密文供降级，只把到期时间归零 */
export async function expireToken(account: AccountRecord, kind: TokenKind): Promise<void> {
    const docId = tokenDocId(account.appid, kind)
    tokenCache.invalidate(docId)
    await getStore().updateDoc(WECHAT_COLLECTIONS.tokens, docId, { expiresAt: 0, updatedAt: Date.now() })
}

/**
 * 校验账号凭据：真实请求一次凭据接口但不强制刷新，避免影响线上令牌。
 * 成功即写入 verifiedAt，失败原样抛微信域错误。
 */
export async function verifyAccountCredentials(account: AccountRecord): Promise<void> {
    await requestToken(account, TOKEN_KINDS.accessToken, false)
    await markAccountVerified(account.alias, account.appid)
}

/** 判断错误是否属于令牌失效：供网关决定强制刷新后重放一次 */
export function shouldRefreshToken(error: unknown): boolean {
    return WechatApiError.is(error) && isTokenInvalidCode(error.errcode)
}
