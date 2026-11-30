/**
 * 存储层：11 个集合的常量、SDK 单例、显式数据动作与只读缓存兜底。
 * 复用约定：所有集合操作收敛为少量显式动作，业务层不持有 db 实例；`updateWhere` 必须返回受影响条数，
 * 它是 version CAS 的唯一判据（抢刷新权、幂等记录回退、半开探测权都靠它）；未知值收窄与
 * 带 stale 兜底的 TTL 缓存统一复用 cloudbase/middleware，不在本模块重复定义。
 * 关键约束：`insertDoc` 独立于 `setDoc`，nonce 与幂等记录依赖「主键冲突」语义实现先占位后执行；
 * 配额自增同样依赖「插入带初值 → 冲突则原子 inc」的 upsert，禁止读改写，避免并发首次写入丢计数；
 * SDK 的类型声明把结果一律标为 any 且字段可选，故本模块统一先落 unknown 再收窄，禁止双重断言。
 */
import cloudbase from '@cloudbase/js-sdk'
import { ConfigMissingError, getConfig } from './config'
import { CACHE_TTL_MS, COLLECTIONS } from './constants'
import { MSG } from './messages'
import type { AccountRecord, CacheReadResult, ClientRecord, DailyQuota, QueryOptions } from '../types'
import { createTtlCache, isRecord } from '../../../middleware'

export { COLLECTIONS }

/** SDK 实例类型：由 SDK 自身的返回值推导，避免依赖其 ambient 命名空间类型 */
type CloudbaseApp = ReturnType<typeof cloudbase.init>
type DatabaseHandle = ReturnType<CloudbaseApp['database']>

/** 数据集合不可用：连接失败或返回结构不可解析，由入口决定降级或 500 */
export class StoreUnavailableError extends Error {
    public constructor(message: string) {
        super(message)
        this.name = 'StoreUnavailableError'
    }
}

let databaseHandle: DatabaseHandle | null = null

/**
 * 取数据库实例：惰性初始化，单测导入本模块不会触发 SDK 加载。
 * 凭据按优先级取用：运维脚本（CLOUDBASE_OPS_MODE=1 时的 TENCENTCLOUD_SECRETID/SECRETKEY）
 * → 云函数内的服务端 API Key（accessKey）→ 无凭据（运行期必然失败）。
 * 环境 ID 必填：云函数内平台不注入临时凭据，SDK 也无法从事件或符号推断环境。
 */
function getDatabase(): DatabaseHandle {
    if (databaseHandle !== null) {
        return databaseHandle
    }
    const config = getConfig()
    // 环境 ID 由部署配置注入：事件与 Web 两种形态都以显式 env 初始化，避免依赖 SDK 的
    // SYMBOL_CURRENT_ENV（该符号在长驻进程中无法解析，且 SDK 类型把 env 声明为 string）
    if (config.envId === null) {
        throw new ConfigMissingError('CLOUDBASE_ENV_ID')
    }
    // Web 函数进程内 SDK 无法稳定推断地域，注入了 TENCENTCLOUD_REGION 时显式传入
    const regionOption = config.region === null ? {} : { region: config.region }
    const app: CloudbaseApp =
        config.opsSecretId !== null && config.opsSecretKey !== null
            ? cloudbase.init({
                  env: config.envId,
                  ...regionOption,
                  secretId: config.opsSecretId,
                  secretKey: config.opsSecretKey,
                  ...(config.opsSessionToken === null ? {} : { sessionToken: config.opsSessionToken }),
              })
            // 云函数内平台不注入临时凭据（实测 TENCENTCLOUD_SECRETID 等均不存在），
            // 服务端 API Key 是唯一可用的身份来源，SDK 以 accessKey 形式携带
            : config.apiKey !== null
              ? cloudbase.init({ env: config.envId, ...regionOption, accessKey: config.apiKey })
              : cloudbase.init({ env: config.envId, ...regionOption })
    databaseHandle = app.database()
    return databaseHandle
}

/** 仅供测试注入或重置数据库句柄 */
export function resetDatabaseHandle(): void {
    databaseHandle = null
}

/** 从 SDK 返回值里取 data 数组并逐项收窄 */
function readDataArray(response: unknown): Record<string, unknown>[] {
    if (!isRecord(response)) {
        return []
    }
    const data = response['data']
    if (!Array.isArray(data)) {
        return []
    }
    const items: Record<string, unknown>[] = []
    for (const item of data) {
        if (isRecord(item)) {
            items.push(item)
        }
    }
    return items
}

/** 从 update / set 返回值里取受影响条数，缺失按 0 处理（保守：视为「我输了」） */
function readUpdated(response: unknown): number {
    if (!isRecord(response)) {
        return 0
    }
    const updated = response['updated']
    return typeof updated === 'number' ? updated : 0
}

/** 从 remove 返回值里取删除条数 */
function readDeleted(response: unknown): number {
    if (!isRecord(response)) {
        return 0
    }
    const deleted = response['deleted']
    return typeof deleted === 'number' ? deleted : 0
}

/** 从异常里取错误码与文案，用于判定「主键冲突」与「文档不存在」 */
function readErrorInfo(error: unknown): { code: string; message: string } {
    if (!isRecord(error)) {
        return { code: '', message: String(error) }
    }
    const code = error['code']
    const message = error['message']
    return {
        code: typeof code === 'string' ? code.toUpperCase() : '',
        message: typeof message === 'string' ? message : '',
    }
}

/**
 * 判定主键冲突。
 * 文档数据库在 `_id` 已存在时拒绝写入，但 SDK 的类型声明未给出专用错误码，
 * 故同时匹配错误码与文案；两者都不命中时按「非冲突」上抛，绝不把未知错误当成冲突吞掉。
 * 该判定的确切形态待 T-38 类实测确认（与网关能力实测一并记录）。
 */
function isDuplicateKeyError(error: unknown): boolean {
    const { code, message } = readErrorInfo(error)
    const haystack = `${code} ${message}`.toUpperCase()
    return (
        haystack.includes('DUPLICATE') ||
        haystack.includes('ALREADY EXISTS') ||
        haystack.includes('ALREADY_EXIST') ||
        haystack.includes('PRIMARY KEY') ||
        haystack.includes('_ID CONFLICT')
    )
}

/**
 * 判定「文档不存在」。
 * 不同驱动在读取不存在的主键时可能返回空 data，也可能抛错；
 * 这里只在错误信息明确指向「不存在」时返回 true，其余一律按故障上抛。
 */
function isNotFoundError(error: unknown): boolean {
    const { code, message } = readErrorInfo(error)
    const haystack = `${code} ${message}`.toUpperCase()
    return (
        haystack.includes('NOT FOUND') ||
        haystack.includes('NOT_FOUND') ||
        haystack.includes('DOCUMENT_NOT_EXIST') ||
        haystack.includes('DOC_NOT_EXIST') ||
        haystack.includes('DOCUMENT NOT EXIST')
    )
}

/** 按主键读单条：不存在返回 null，连接失败抛 StoreUnavailableError */
export async function getDoc(collection: string, id: string): Promise<Record<string, unknown> | null> {
    try {
        const response: unknown = await getDatabase().collection(collection).doc(id).get()
        const [first] = readDataArray(response)
        return first ?? null
    } catch (error) {
        if (isNotFoundError(error)) {
            return null
        }
        throw new StoreUnavailableError(MSG.store.readFailed(collection))
    }
}

/** 按条件列取若干条：用于设备列表与 IP 名单分页 */
export async function queryDocs(
    collection: string,
    condition: Record<string, unknown>,
    options: QueryOptions,
): Promise<Record<string, unknown>[]> {
    try {
        let effectiveCondition: Record<string, unknown> = condition
        if (options.lessThan !== undefined) {
            // SDK 把指令返回值标为 any，先落 unknown 再赋值，避免 any 扩散到写库参数
            const lessThan: unknown = getDatabase().command.lt(options.lessThan.value)
            effectiveCondition = { ...condition, [options.lessThan.field]: lessThan }
        }
        let query = getDatabase().collection(collection).where(effectiveCondition)
        if (options.orderByField !== undefined) {
            query = query.orderBy(options.orderByField, options.orderDirection ?? 'desc')
        }
        if (options.skip !== undefined) {
            query = query.skip(options.skip)
        }
        const response: unknown = await query.limit(options.limit).get()
        return readDataArray(response)
    } catch {
        throw new StoreUnavailableError(MSG.store.queryFailed(collection))
    }
}

/** 覆盖写入（不存在则创建）：用于令牌、熔断、名单等整体替换语义的记录 */
export async function setDoc(collection: string, id: string, data: Record<string, unknown>): Promise<void> {
    try {
        // doc(id) 已指定主键；pgdoc 下 set 载荷再带 _id 会报 INVALID_PARAM「不能更新_id的值」
        await getDatabase()
            .collection(collection)
            .doc(id)
            .set(data)
    } catch {
        throw new StoreUnavailableError(MSG.store.writeFailed(collection))
    }
}

/**
 * 插入新文档：返回 true 表示插入成功，false 表示主键已存在（调用方据此判定重放）。
 * 与 setDoc 分离的原因：nonce 与幂等占位必须先占位后执行，不能先查后写。
 */
export async function insertDoc(collection: string, id: string, data: Record<string, unknown>): Promise<boolean> {
    try {
        await getDatabase()
            .collection(collection)
            .add({ ...data, _id: id })
        return true
    } catch (error) {
        if (isDuplicateKeyError(error)) {
            return false
        }
        throw new StoreUnavailableError(MSG.store.insertFailed(collection))
    }
}

/** pgdoc 下直接 update 把当前为 null 的字段改成对象会失败，显式 $set 可绕过 */
function toUpdatePayload(patch: Record<string, unknown>): Record<string, unknown> {
    return { $set: patch }
}

/** 按主键更新：返回受影响条数，0 表示文档不存在 */
export async function updateDoc(collection: string, id: string, patch: Record<string, unknown>): Promise<number> {
    try {
        const response: unknown = await getDatabase().collection(collection).doc(id).update(toUpdatePayload(patch))
        return readUpdated(response)
    } catch {
        throw new StoreUnavailableError(MSG.store.updateFailed(collection))
    }
}

/**
 * 条件更新：返回受影响条数。
 * version CAS 的唯一判据——`updated === 0` 必须被当作「我输了，读别人的」，不可忽略。
 */
export async function updateWhere(
    collection: string,
    condition: Record<string, unknown>,
    patch: Record<string, unknown>,
): Promise<number> {
    try {
        const response: unknown = await getDatabase().collection(collection).where(condition).update(toUpdatePayload(patch))
        return readUpdated(response)
    } catch {
        throw new StoreUnavailableError(MSG.store.updateWhereFailed(collection))
    }
}

/**
 * 原子自增：先一次性插入带初值的文档，主键冲突时改走 SDK 的原子 inc 指令。
 * 不能「先读 → 建零值 → 自增」：并发首次写入会互相覆盖，导致配额计数丢失。
 * 返回值仅为首次插入的初值或更新影响条数，不表示当前计数，需要计数请另读 getDoc。
 */
export async function incField(
    collection: string,
    id: string,
    field: string,
    delta: number,
    initial: Record<string, unknown> = {},
): Promise<void> {
    const isInserted = await insertDoc(collection, id, { ...initial, [field]: delta })
    if (isInserted) {
        return
    }
    // 文档已存在：用 SDK 的原子指令自增，不读当前值，避免读改写竞态
    // SDK 把更新指令的返回类型声明为 any，先落到 unknown 再使用，避免 any 扩散到写库参数
    const increment: unknown = getDatabase().command.inc(delta)
    // 原子指令必须原样传给 SDK，不能经过 updateDoc 的 $set 包装
    try {
        await getDatabase().collection(collection).doc(id).update({ [field]: increment })
    } catch {
        throw new StoreUnavailableError(MSG.store.updateFailed(collection))
    }
}

/** 按主键删除：返回删除条数 */
export async function removeDoc(collection: string, id: string): Promise<number> {
    try {
        const response: unknown = await getDatabase().collection(collection).doc(id).remove()
        return readDeleted(response)
    } catch {
        throw new StoreUnavailableError(MSG.store.removeFailed(collection))
    }
}

const clientCache = createTtlCache<ClientRecord>(CACHE_TTL_MS)
const accountCache = createTtlCache<AccountRecord>(CACHE_TTL_MS)

/** 收窄配额四档：缺项按 0 处理，避免未配置的档位变成无限额 */
function toDailyQuota(raw: unknown): DailyQuota {
    if (!isRecord(raw)) {
        return { read: 0, write: 0, upload: 0, publish: 0 }
    }
    const read = raw['read']
    const write = raw['write']
    const upload = raw['upload']
    const publish = raw['publish']
    return {
        read: typeof read === 'number' ? read : 0,
        write: typeof write === 'number' ? write : 0,
        upload: typeof upload === 'number' ? upload : 0,
        publish: typeof publish === 'number' ? publish : 0,
    }
}

/** 收窄字符串数组：遇到非字符串项直接判为非法配置（返回 null） */
function toStringArray(raw: unknown): readonly string[] | null {
    if (!Array.isArray(raw)) {
        return null
    }
    const items: string[] = []
    for (const item of raw) {
        if (typeof item !== 'string') {
            return null
        }
        items.push(item)
    }
    return items
}

/** 收窄客户端档案：关键字段必须齐全，缺项按非法配置处理 */
function toClientRecord(raw: Record<string, unknown>): ClientRecord | null {
    const id = raw['_id']
    const secretCipher = raw['secretCipher']
    const actions = toStringArray(raw['actions'])
    const accounts = toStringArray(raw['accounts'])
    const status = raw['status']
    const role = raw['role']
    if (
        typeof id !== 'string' ||
        typeof secretCipher !== 'string' ||
        actions === null ||
        accounts === null ||
        (status !== 'active' && status !== 'disabled') ||
        (role !== 'owner' && role !== 'member')
    ) {
        return null
    }
    const secretCipherNext = raw['secretCipherNext']
    const deviceId = raw['deviceId']
    const group = raw['group']
    const deviceName = raw['deviceName']
    const qps = raw['qps']
    const burst = raw['burst']
    const failedAttempts = raw['failedAttempts']
    const createdAt = raw['createdAt']
    const lastSeenAt = raw['lastSeenAt']
    return {
        _id: id,
        deviceId: typeof deviceId === 'string' ? deviceId : id,
        group: typeof group === 'string' ? group : 'home',
        role,
        deviceName: typeof deviceName === 'string' ? deviceName : id,
        status,
        secretCipher,
        secretCipherNext: typeof secretCipherNext === 'string' ? secretCipherNext : null,
        actions,
        accounts,
        qps: typeof qps === 'number' ? qps : 5,
        burst: typeof burst === 'number' ? burst : 10,
        dailyQuota: toDailyQuota(raw['dailyQuota']),
        failedAttempts: typeof failedAttempts === 'number' ? failedAttempts : 0,
        createdAt: typeof createdAt === 'number' ? createdAt : 0,
        lastSeenAt: typeof lastSeenAt === 'number' ? lastSeenAt : null,
    }
}

/** 收窄账号记录 */
function toAccountRecord(raw: Record<string, unknown>): AccountRecord | null {
    const id = raw['_id']
    const appid = raw['appid']
    const secretCipher = raw['secretCipher']
    const status = raw['status']
    if (typeof id !== 'string' || typeof appid !== 'string' || typeof secretCipher !== 'string') {
        return null
    }
    const verified = raw['verified']
    const note = raw['note']
    const createdAt = raw['createdAt']
    return {
        _id: id,
        appid,
        secretCipher,
        verified: verified === true,
        status: status === 'disabled' ? 'disabled' : 'active',
        note: typeof note === 'string' ? note : '',
        createdAt: typeof createdAt === 'number' ? createdAt : 0,
    }
}

/**
 * 读客户端档案，带 60 秒只读缓存。
 * 回源失败时若存在旧档案则放行并标记降级（isDegraded = true）——调用方据此跳过配额自增、
 * 拒绝非幂等写动作；没有缓存的客户端返回 record = null 且不降级，由入口给 500。
 */
export async function getClient(clientId: string): Promise<CacheReadResult<ClientRecord>> {
    const cached = clientCache.read(clientId)
    if (cached.fresh !== null) {
        return { record: cached.fresh, isDegraded: false }
    }
    try {
        const raw = await getDoc(COLLECTIONS.clients, clientId)
        if (raw === null) {
            clientCache.invalidate(clientId)
            return { record: null, isDegraded: false }
        }
        const record = toClientRecord(raw)
        if (record === null) {
            return { record: null, isDegraded: false }
        }
        clientCache.set(clientId, record)
        return { record, isDegraded: false }
    } catch (error) {
        if (cached.stale !== null) {
            return { record: cached.stale, isDegraded: true }
        }
        throw error
    }
}

/** 读账号记录，带 60 秒只读缓存；降级语义与 getClient 一致 */
export async function getAccount(alias: string): Promise<CacheReadResult<AccountRecord>> {
    const cached = accountCache.read(alias)
    if (cached.fresh !== null) {
        return { record: cached.fresh, isDegraded: false }
    }
    try {
        const raw = await getDoc(COLLECTIONS.accounts, alias)
        if (raw === null) {
            accountCache.invalidate(alias)
            return { record: null, isDegraded: false }
        }
        const record = toAccountRecord(raw)
        if (record === null) {
            return { record: null, isDegraded: false }
        }
        accountCache.set(alias, record)
        return { record, isDegraded: false }
    } catch (error) {
        if (cached.stale !== null) {
            return { record: cached.stale, isDegraded: true }
        }
        throw error
    }
}

/** 主动失效单个客户端档案：设备停用后必须立即生效，不能等 60 秒 TTL */
export function invalidateClientCache(clientId: string): void {
    clientCache.invalidate(clientId)
}

/** 清空只读缓存：仅供测试与凭据变更后的主动失效 */
export function clearReadCache(): void {
    clientCache.clear()
    accountCache.clear()
}

/**
 * 把缓存条目标记为过期但保留其值，用于验证「回源失败时用旧档案兜底」。
 * 仅测试使用：正常路径下过期条目会被下一次成功的回源覆盖。
 */
export function expireReadCacheForTest(): void {
    clientCache.expireAll()
    accountCache.expireAll()
}
