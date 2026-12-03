/**
 * 通用幂等状态机：三状态占位、重放、冲突与成功/失败写回，状态全部经注入的存储适配器读写。
 * 复用约定：主键派生、过期时间、重放字段与错误构造由调用方注入；本模块只编排状态流转，
 * 不绑定具体业务集合、动作表或错误码，也不依赖任何 SDK。
 * 关键约束：未登记键缺失一律拒绝，绝不「先执行再补键」；pending 超时按 CAS 接管，
 * 让卡死的占位可以被后续请求接手而不是永久冲突；写回只更新白名单字段，不回显凭据。
 */

/** 幂等记录状态 */
export type IdempotencyStatus = 'pending' | 'done' | 'failed'

/** 幂等存储适配器：由业务注入 */
export interface IdempotencyStore {
    readonly get: (id: string) => Promise<Record<string, unknown> | null>
    readonly insert: (id: string, value: Record<string, unknown>) => Promise<boolean>
    readonly set: (id: string, value: Record<string, unknown>) => Promise<void>
    /** 条件写入：仅当记录仍满足 condition 时写入，返回是否命中（pending 超时接管用） */
    readonly replaceWhere: (id: string, condition: Record<string, unknown>, value: Record<string, unknown>) => Promise<boolean>
}

/** 幂等工厂选项 */
export interface IdempotencyOptions {
    readonly store: IdempotencyStore
    /** 记录主键派生：由业务绑定身份、动作与键 */
    readonly recordId: (clientId: string, action: string, key: string) => string
    /** pending 超时阈值：超过后允许重试 */
    readonly stuckMs: number
    /** 记录过期时间字段值 */
    readonly expiry: (now: number) => number
    /** 非幂等动作缺少键时的错误 */
    readonly missingKey: () => Error
    /** 并发冲突错误：参数为建议重试秒数 */
    readonly conflict: (retryAfterSeconds: number) => Error
    /** pending 超时告警回调：由业务决定是否记日志 */
    readonly onStuck: (id: string) => void
    /** 成功后允许回放的字段白名单：按动作声明 */
    readonly replayFields: (action: string) => readonly string[]
}

/** 占位结果 */
export type ClaimOutcome =
    | { readonly kind: 'claim'; readonly recordId: string }
    | { readonly kind: 'replay'; readonly data: Record<string, unknown> }
    | { readonly kind: 'conflict'; readonly retryAfterSeconds: number }

/** 幂等能力 */
export interface IdempotencyManager {
    readonly claim: (clientId: string, action: string, key: string | null, requestId: string) => Promise<ClaimOutcome | null>
    readonly complete: (recordId: string, action: string, data: Record<string, unknown>) => Promise<void>
    readonly fail: (recordId: string, errorCode: string) => Promise<void>
}

/** 收窄幂等记录 */
function readStatus(raw: Record<string, unknown>): { status: IdempotencyStatus; createdAt: number } | null {
    const status = raw['status']
    const createdAt = raw['createdAt']
    if (status !== 'pending' && status !== 'done' && status !== 'failed') {
        return null
    }
    return { status, createdAt: typeof createdAt === 'number' ? createdAt : 0 }
}

/** 按白名单裁剪回放字段 */
function pickReplayData(raw: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
    const result: Record<string, unknown> = {}
    for (const field of fields) {
        const value = raw[field]
        if (value !== undefined) {
            result[field] = value
        }
    }
    return result
}

/** 创建幂等管理器 */
export function createIdempotencyManager(options: IdempotencyOptions): IdempotencyManager {
    const { store } = options

    async function claim(
        clientId: string,
        action: string,
        key: string | null,
        requestId: string,
    ): Promise<ClaimOutcome | null> {
        if (key === null) {
            throw options.missingKey()
        }
        const id = options.recordId(clientId, action, key)
        const now = Date.now()
        const isInserted = await store.insert(id, {
            status: 'pending',
            requestId,
            createdAt: now,
            updatedAt: now,
            expireAt: options.expiry(now),
        })
        if (isInserted) {
            return { kind: 'claim', recordId: id }
        }

        const raw = await store.get(id)
        const record = raw === null ? null : readStatus(raw)
        if (record === null) {
            throw options.conflict(1)
        }
        if (record.status === 'done') {
            return { kind: 'replay', data: pickReplayData(raw ?? {}, options.replayFields(action)) }
        }
        if (record.status === 'failed') {
            return { kind: 'conflict', retryAfterSeconds: 1 }
        }
        if (now - record.createdAt > options.stuckMs) {
            options.onStuck(id)
            // CAS 接管：以旧 createdAt 为条件重写占位，只有一个请求能抢到，其余继续冲突
            const isTakenOver = await store.replaceWhere(
                id,
                { status: 'pending', createdAt: record.createdAt },
                {
                    status: 'pending',
                    requestId,
                    createdAt: now,
                    updatedAt: now,
                    expireAt: options.expiry(now),
                },
            )
            return isTakenOver
                ? { kind: 'claim', recordId: id }
                : { kind: 'conflict', retryAfterSeconds: 1 }
        }
        return { kind: 'conflict', retryAfterSeconds: 1 }
    }

    async function complete(recordId: string, action: string, data: Record<string, unknown>): Promise<void> {
        // 白名单字段平铺存入：回放时按同名字段取回，若整体塞进 result 会多套一层
        await store.set(recordId, {
            ...pickReplayData(data, options.replayFields(action)),
            status: 'done',
            updatedAt: Date.now(),
        })
    }

    async function fail(recordId: string, errorCode: string): Promise<void> {
        await store.set(recordId, {
            status: 'failed',
            errorCode,
            updatedAt: Date.now(),
        })
    }

    return { claim, complete, fail }
}
