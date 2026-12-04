/**
 * 公众号账号服务：账号档案的读写、敏感字段加解密、别名与 AppID 唯一性校验及解析缓存。
 * 复用约定：加解密委托 secret-box，存储委托 store，缓存复用 runtime 的 createTtlCache。
 * 关键约束：对外只返回掩码字段，绝不回显 AppSecret 与 EncodingAESKey；
 * 解密失败的档案视为不可用（返回 null），不得带残缺凭据进入业务链路。
 */
import { ACCOUNT_ALIAS_PATTERN, ACCOUNT_CACHE_TTL_MS, ACCOUNT_STATUSES, AES_KEY_PATTERN, APPID_PATTERN, MSG_MODES, WECHAT_COLLECTIONS } from './constants'
import { MESSAGES } from './messages'
import { readDocNumber, readDocString } from './record-fields'
import { WechatRequestError } from './response'
import { getSecretBox } from './secret-box'
import { getStore } from './store'
import { createTtlCache } from '../../../packages/runtime/src/middleware'

/** 加解密方式联合 */
export type MsgMode = typeof MSG_MODES[number]

/** 账号状态联合 */
export type AccountStatus = typeof ACCOUNT_STATUSES[number]

/** 解密后的账号档案：仅在服务端内部流转 */
export interface AccountRecord {
    readonly alias: string
    readonly appid: string
    readonly appName: string
    readonly type: string
    readonly appSecret: string
    readonly token: string
    readonly encodingAesKey: string
    readonly msgMode: MsgMode
    readonly status: AccountStatus
    readonly remark: string
    readonly createdAt: number
    readonly updatedAt: number
    readonly verifiedAt: number | null
}

/** 对外账号视图：只含掩码与元信息 */
export interface SafeAccount {
    readonly alias: string
    readonly appid: string
    readonly appName: string
    readonly type: string
    readonly appSecretMask: string
    readonly hasToken: boolean
    readonly hasAesKey: boolean
    readonly msgMode: MsgMode
    readonly status: AccountStatus
    readonly remark: string
    readonly createdAt: number
    readonly updatedAt: number
    readonly verifiedAt: number | null
}

/** 新增或整字段更新入参 */
export interface SaveAccountInput {
    readonly alias: string
    readonly appid: string
    readonly appName?: string
    readonly type?: string
    readonly appSecret: string
    readonly token?: string
    readonly encodingAesKey?: string
    readonly msgMode?: string
    readonly remark?: string
    readonly status?: string
}

/** 局部更新入参：只允许改展示与状态字段 */
export interface AccountPatch {
    readonly appName?: string
    readonly remark?: string
    readonly msgMode?: string
    readonly status?: string
}

/** 判断取值是否在允许集合内 */
function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
    return typeof value === 'string' && (allowed as readonly string[]).includes(value)
}

/** 解密可空字段：空密文返回空串 */
function openOptional(cipher: string, open: (value: string) => string): string {
    return cipher.length === 0 ? '' : open(cipher)
}

/** 文档转内部档案：任一必填字段非法或解密失败返回 null */
function toAccountRecord(alias: string, raw: Record<string, unknown>): AccountRecord | null {
    const appid = readDocString(raw, 'appid')
    const appSecretCipher = readDocString(raw, 'appSecretCipher')
    const msgMode = raw['msgMode']
    const status = raw['status']
    if (appid.length === 0 || appSecretCipher.length === 0 || !isOneOf(msgMode, MSG_MODES) || !isOneOf(status, ACCOUNT_STATUSES)) {
        return null
    }
    try {
        const box = getSecretBox()
        return {
            alias,
            appid,
            appName: readDocString(raw, 'appName'),
            type: readDocString(raw, 'type'),
            appSecret: box.open(appSecretCipher),
            token: openOptional(readDocString(raw, 'tokenCipher'), (value) => box.open(value)),
            encodingAesKey: openOptional(readDocString(raw, 'aesKeyCipher'), (value) => box.open(value)),
            msgMode,
            status,
            remark: readDocString(raw, 'remark'),
            createdAt: readDocNumber(raw, 'createdAt'),
            updatedAt: readDocNumber(raw, 'updatedAt'),
            verifiedAt: typeof raw['verifiedAt'] === 'number' ? raw['verifiedAt'] : null,
        }
    } catch {
        return null
    }
}

/** 内部档案转对外视图：敏感字段只给掩码与存在性 */
function toSafeAccount(record: AccountRecord): SafeAccount {
    return {
        alias: record.alias,
        appid: record.appid,
        appName: record.appName,
        type: record.type,
        appSecretMask: getSecretBox().mask(record.appSecret),
        hasToken: record.token.length > 0,
        hasAesKey: record.encodingAesKey.length > 0,
        msgMode: record.msgMode,
        status: record.status,
        remark: record.remark,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        verifiedAt: record.verifiedAt,
    }
}

/** 账号解析缓存：键为别名或 AppID */
const accountCache = createTtlCache<AccountRecord>(ACCOUNT_CACHE_TTL_MS)

/** 失效缓存：别名与 AppID 两个键都要清理 */
export function invalidateAccount(alias: string, appid: string | null): void {
    accountCache.invalidate(alias)
    if (appid !== null) accountCache.invalidate(appid)
}

/** 仅供测试清空缓存 */
export function resetAccountCacheForTest(): void {
    accountCache.clear()
}

/** 按别名或 AppID 解析账号：先主键精确读，未命中再按 appid 查询 */
export async function resolveAccount(identifier: string): Promise<AccountRecord | null> {
    const cached = accountCache.read(identifier)
    if (cached.fresh !== null) return cached.fresh
    const store = getStore()
    const direct = await store.getDoc(WECHAT_COLLECTIONS.accounts, identifier)
    if (direct !== null) {
        const record = toAccountRecord(identifier, direct)
        if (record !== null) {
            accountCache.set(identifier, record)
            accountCache.set(record.appid, record)
        }
        return record
    }
    const matches = await store.queryDocs(WECHAT_COLLECTIONS.accounts, { appid: identifier }, { limit: 1 })
    const found = matches[0]
    if (found === undefined) return null
    const record = toAccountRecord(readDocString(found, 'alias'), found)
    if (record !== null) {
        accountCache.set(identifier, record)
        accountCache.set(record.alias, record)
    }
    return record
}

/** 解析账号并要求可用：不存在 404，停用 403 */
export async function requireActiveAccount(identifier: string): Promise<AccountRecord> {
    const record = await resolveAccount(identifier)
    if (record === null) {
        throw new WechatRequestError(404, 'ACCOUNT_NOT_FOUND', MESSAGES.accountNotFound)
    }
    if (record.status !== 'active') {
        throw new WechatRequestError(403, 'ACCOUNT_DISABLED', MESSAGES.accountDisabled)
    }
    return record
}

/** 列出全部账号：按别名升序，最多 100 个 */
export async function listAccounts(): Promise<readonly SafeAccount[]> {
    const store = getStore()
    const docs = await store.queryDocs(WECHAT_COLLECTIONS.accounts, {}, { orderByField: 'alias', orderDirection: 'asc', limit: 100 })
    return docs
        .map((doc) => toAccountRecord(readDocString(doc, 'alias'), doc))
        .filter((record): record is AccountRecord => record !== null)
        .map(toSafeAccount)
}

/** 读取单个账号视图 */
export async function readAccount(alias: string): Promise<SafeAccount | null> {
    const record = await resolveAccount(alias)
    return record === null ? null : toSafeAccount(record)
}

/** 校验账号入参：非法时抛 400 */
function assertSaveInput(input: SaveAccountInput): void {
    if (!ACCOUNT_ALIAS_PATTERN.test(input.alias)) {
        throw new WechatRequestError(400, 'ACCOUNT_INVALID', '账号别名必须是小写字母或数字开头、2–32 位')
    }
    if (!APPID_PATTERN.test(input.appid)) {
        throw new WechatRequestError(400, 'ACCOUNT_INVALID', 'AppID 格式不合法')
    }
    if (input.appSecret.length < 16 || input.appSecret.length > 64) {
        throw new WechatRequestError(400, 'ACCOUNT_INVALID', 'AppSecret 长度不合法')
    }
    if (input.token !== undefined && input.token.length > 0 && (input.token.length < 3 || input.token.length > 32)) {
        throw new WechatRequestError(400, 'ACCOUNT_INVALID', '服务器配置 Token 长度必须为 3–32 位')
    }
    if (input.encodingAesKey !== undefined && input.encodingAesKey.length > 0 && !AES_KEY_PATTERN.test(input.encodingAesKey)) {
        throw new WechatRequestError(400, 'ACCOUNT_INVALID', 'EncodingAESKey 必须是 43 位 base64 字符')
    }
    if (input.msgMode !== undefined && !isOneOf(input.msgMode, MSG_MODES)) {
        throw new WechatRequestError(400, 'ACCOUNT_INVALID', '消息加解密方式不合法')
    }
    if (input.status !== undefined && !isOneOf(input.status, ACCOUNT_STATUSES)) {
        throw new WechatRequestError(400, 'ACCOUNT_INVALID', '账号状态不合法')
    }
}

/** 校验 AppID 未被其它别名占用 */
async function assertAppidAvailable(alias: string, appid: string): Promise<void> {
    const store = getStore()
    const total = await store.countDocs(WECHAT_COLLECTIONS.accounts, { appid })
    if (total === 0) return
    const existing = await resolveAccount(appid)
    if (existing !== null && existing.alias !== alias) {
        throw new WechatRequestError(409, 'ACCOUNT_APPID_EXISTS', MESSAGES.accountAppidExists)
    }
}

/** 新增或整字段更新账号：POST 语义，未提供可选字段时清空对应配置 */
export async function saveAccount(input: SaveAccountInput): Promise<SafeAccount> {
    assertSaveInput(input)
    await assertAppidAvailable(input.alias, input.appid)
    const store = getStore()
    const box = getSecretBox()
    const now = Date.now()
    const existing = await store.getDoc(WECHAT_COLLECTIONS.accounts, input.alias)
    const createdAt = existing === null ? now : readDocNumber(existing, 'createdAt')
    const doc: Record<string, unknown> = {
        appid: input.appid,
        appName: input.appName ?? '',
        type: input.type ?? 'service',
        appSecretCipher: box.seal(input.appSecret),
        tokenCipher: input.token === undefined || input.token.length === 0 ? '' : box.seal(input.token),
        aesKeyCipher: input.encodingAesKey === undefined || input.encodingAesKey.length === 0 ? '' : box.seal(input.encodingAesKey),
        msgMode: input.msgMode ?? 'safe',
        status: input.status ?? 'active',
        remark: input.remark ?? '',
        createdAt,
        updatedAt: now,
        verifiedAt: existing === null ? null : readDocNumber(existing, 'verifiedAt'),
    }
    if (existing === null) {
        const isInserted = await store.insertDoc(WECHAT_COLLECTIONS.accounts, input.alias, doc)
        if (!isInserted) {
            // 主键冲突可能是别名重复或 appid 唯一索引冲突，回读后区分
            const conflict = await store.getDoc(WECHAT_COLLECTIONS.accounts, input.alias)
            if (conflict !== null) throw new WechatRequestError(409, 'ACCOUNT_EXISTS', '账号别名已存在')
            throw new WechatRequestError(409, 'ACCOUNT_APPID_EXISTS', MESSAGES.accountAppidExists)
        }
    } else {
        await store.updateDoc(WECHAT_COLLECTIONS.accounts, input.alias, doc)
    }
    invalidateAccount(input.alias, input.appid)
    const record = toAccountRecord(input.alias, doc)
    if (record === null) throw new WechatRequestError(500, 'INTERNAL_ERROR', MESSAGES.internal)
    return toSafeAccount(record)
}

/** 局部更新账号：只允许展示与状态字段，密钥变更必须走整字段更新 */
export async function updateAccount(alias: string, patch: AccountPatch): Promise<SafeAccount> {
    const record = await resolveAccount(alias)
    if (record === null) throw new WechatRequestError(404, 'ACCOUNT_NOT_FOUND', MESSAGES.accountNotFound)
    const fields: Record<string, unknown> = { updatedAt: Date.now() }
    if (patch.appName !== undefined) fields['appName'] = patch.appName
    if (patch.remark !== undefined) fields['remark'] = patch.remark
    if (patch.msgMode !== undefined) {
        if (!isOneOf(patch.msgMode, MSG_MODES)) throw new WechatRequestError(400, 'ACCOUNT_INVALID', '消息加解密方式不合法')
        fields['msgMode'] = patch.msgMode
    }
    if (patch.status !== undefined) {
        if (!isOneOf(patch.status, ACCOUNT_STATUSES)) throw new WechatRequestError(400, 'ACCOUNT_INVALID', '账号状态不合法')
        fields['status'] = patch.status
    }
    await getStore().updateDoc(WECHAT_COLLECTIONS.accounts, alias, fields)
    invalidateAccount(alias, record.appid)
    const updated = await resolveAccount(alias)
    if (updated === null) throw new WechatRequestError(500, 'INTERNAL_ERROR', MESSAGES.internal)
    return toSafeAccount(updated)
}

/** 标记账号校验时间 */
export async function markAccountVerified(alias: string, appid: string): Promise<void> {
    await getStore().updateDoc(WECHAT_COLLECTIONS.accounts, alias, { verifiedAt: Date.now() })
    invalidateAccount(alias, appid)
}

/** 主密钥轮换后的批量重加密：逐账号解密再以当前密钥加密，失败项跳过 */
export async function reencryptAccounts(): Promise<{ total: number; updated: number }> {
    const store = getStore()
    const box = getSecretBox()
    const batchSize = 100
    let skip = 0
    let total = 0
    let updated = 0
    while (true) {
        const docs = await store.queryDocs(WECHAT_COLLECTIONS.accounts, {}, {
            orderByField: 'createdAt',
            orderDirection: 'asc',
            skip,
            limit: batchSize,
        })
        if (docs.length === 0) break
        total += docs.length
        for (const doc of docs) {
            const alias = readDocString(doc, '_id')
            const record = toAccountRecord(alias, doc)
            if (alias.length === 0 || record === null) continue
            await store.updateDoc(WECHAT_COLLECTIONS.accounts, alias, {
                appSecretCipher: box.seal(record.appSecret),
                tokenCipher: record.token.length === 0 ? '' : box.seal(record.token),
                aesKeyCipher: record.encodingAesKey.length === 0 ? '' : box.seal(record.encodingAesKey),
                updatedAt: Date.now(),
            })
            updated += 1
        }
        skip += docs.length
        if (docs.length < batchSize) break
    }
    return { total, updated }
}

/** 删除账号：级联删除令牌文档，返回是否删除成功 */
export async function removeAccount(alias: string): Promise<boolean> {
    const record = await resolveAccount(alias)
    if (record === null) return false
    const store = getStore()
    const deleted = await store.removeDoc(WECHAT_COLLECTIONS.accounts, alias)
    await store.removeDoc(WECHAT_COLLECTIONS.tokens, `${record.appid}_access_token`)
    await store.removeDoc(WECHAT_COLLECTIONS.tokens, `${record.appid}_jsapi_ticket`)
    invalidateAccount(alias, record.appid)
    return deleted > 0
}
