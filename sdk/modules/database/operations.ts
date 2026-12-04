/**
 * 数据库读写执行与结果归一：把「读重试、写不重试」与返回结构收窄集中到一处。
 * 复用约定：QueryBuilder / CollectionHandle / DocumentHandle 的同名方法统一委托本模块，
 * 三类句柄只保留链式构造与参数校验，避免 get/count/remove 各写一遍。
 * 关键约束：写操作绝不重试——重试 update/remove/set 会产生重复副作用或误删；
 * 结果字段缺失时按 0 处理（保守语义：视为「未命中」而非成功）。
 */
import { call } from './chain'
import type { AggregateResult, CountResult, GetResult, RemoveResult, SetResult, UpdateResult } from '../../types'
import type { Chain } from './chain'
import { readDataArray, readNumber, readString, withRetry } from '../../core'

/**
 * 执行只读方法（get / count），网络与限流类错误可安全重试。
 * @param chain 查询、集合或文档的链式对象
 * @param method 方法名
 */
export async function executeRead(chain: Chain, method: 'get' | 'count'): Promise<unknown> {
    return withRetry(() => Promise.resolve(call(chain, method)))
}

/**
 * 执行写入方法（update / remove / set），不重试。
 * @param chain 查询、集合或文档的链式对象
 * @param method 方法名
 * @param args 方法参数
 */
export function executeWrite(chain: Chain, method: string, ...args: unknown[]): Promise<unknown> {
    return Promise.resolve().then(() => call(chain, method, ...args))
}

/** 执行聚合 end：读操作，可安全重试 */
export async function executeAggregateEnd(chain: Chain): Promise<unknown> {
    return withRetry(() => Promise.resolve(call(chain, 'end')))
}

/** 归一聚合结果：可选 requestId 仅在底层提供时出现 */
export function toAggregateResult<T extends Record<string, unknown>>(raw: unknown): AggregateResult<T> {
    const requestId = readString(raw, 'requestId')
    return {
        data: readDataArray(raw).map((row) => row as T),
        ...(requestId === undefined ? {} : { requestId }),
    }
}

/** 归一查询结果 */
export function toGetResult(raw: unknown): GetResult {
    return { data: readDataArray(raw) }
}

/** 归一计数结果 */
export function toCountResult(raw: unknown): CountResult {
    return { total: readNumber(raw, 'total') ?? 0 }
}

/** 归一更新结果 */
export function toUpdateResult(raw: unknown): UpdateResult {
    return { updated: readNumber(raw, 'updated') ?? 0 }
}

/** 归一删除结果 */
export function toRemoveResult(raw: unknown): RemoveResult {
    return { deleted: readNumber(raw, 'deleted') ?? 0 }
}

/** 归一覆盖写入结果：created 仅在底层提供时出现 */
export function toSetResult(raw: unknown): SetResult {
    return { updated: readNumber(raw, 'updated') ?? 0, created: readNumber(raw, 'created') }
}
