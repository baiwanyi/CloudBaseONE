/**
 * 集合引用：封装文档级 CRUD、集合级查询与批量新增。
 * 复用约定：所有参数校验走 guard，写入经 operations；批量新增分批并发以控制限流。
 * 关键约束：addAll 非原子，部分失败时抛 DB_ADD_ALL_PARTIAL 并给出已成功条数。
 */
import { AggregatePipeline } from './aggregate-pipeline'
import { call, toChain } from './chain'
import { DocumentHandle } from './document-handle'
import { validateDocId, validateFilter, validateWriteData } from './guard'
import { executeRead, toCountResult, toGetResult } from './operations'
import { QueryBuilder } from './query-builder'
import type { AddResult, CountResult, GetResult, QueryCondition } from '../../types'
import type { Chain } from './chain'
import { CloudBaseSdkError, isRecord, readString } from '../../core'

/** 批量新增的单批并发上限：兼顾吞吐与连接池/限流压力 */
const ADD_ALL_BATCH_SIZE = 20

/** 归一化 add 结果 */
function toAddResult(raw: unknown, isBatch: boolean): AddResult {
    if (isBatch) {
        const ids: string[] = []
        if (isRecord(raw) && Array.isArray(raw['ids'])) {
            for (const item of raw['ids']) {
                if (typeof item === 'string') ids.push(item)
            }
        }
        return { ids }
    }
    return { id: readString(raw, '_id') ?? readString(raw, 'id') }
}

export class CollectionHandle {
    private readonly chain: Chain

    constructor(chain: Chain) {
        this.chain = chain
    }

    /** 底层集合对象 */
    get raw(): Chain {
        return this.chain
    }

    /** 取文档引用 */
    doc(id: string): DocumentHandle {
        validateDocId(id)
        return new DocumentHandle(toChain(call(this.chain, 'doc', id), 'doc'))
    }

    /** 新增单条文档（允许 _id 用于幂等占位，禁止 _openid） */
    async add(data: Record<string, unknown>): Promise<AddResult> {
        validateWriteData(data, { allowId: true })
        return this.addUnchecked(data)
    }

    /** 跳过重复校验的内部新增，仅供已全量校验的 addAll 使用 */
    private async addUnchecked(data: Record<string, unknown>): Promise<AddResult> {
        const raw: unknown = await call(this.chain, 'add', data)
        return toAddResult(raw, false)
    }

    /** 批量新增：分批并发，部分失败时汇总同批成功项 */
    async addAll(docs: Array<Record<string, unknown>>): Promise<AddResult> {
        if (docs.length === 0) return { ids: [] }
        for (const doc of docs) validateWriteData(doc, { allowId: true })
        const ids: string[] = []
        for (let index = 0; index < docs.length; index += ADD_ALL_BATCH_SIZE) {
            const batch = docs.slice(index, index + ADD_ALL_BATCH_SIZE)
            const results = await Promise.allSettled(batch.map((doc) => this.addUnchecked(doc)))
            const failedIndexes: number[] = []
            let firstError: unknown
            results.forEach((result, offset) => {
                if (result.status === 'fulfilled') {
                    if (result.value.id !== undefined) ids.push(result.value.id)
                    return
                }
                failedIndexes.push(index + offset)
                if (firstError === undefined) firstError = result.reason
            })
            if (failedIndexes.length > 0) {
                throw new CloudBaseSdkError(
                    'DB_ADD_ALL_PARTIAL', 'database',
                    `批量新增部分失败 ${String(failedIndexes.length)} 条（首条下标 ${String(failedIndexes[0] ?? 0)}），已成功 ${String(ids.length)} 条`,
                    { cause: firstError },
                )
            }
        }
        return { ids }
    }

    /** 创建查询 */
    where(condition: QueryCondition = {}): QueryBuilder {
        validateFilter(condition)
        return new QueryBuilder(toChain(call(this.chain, 'where', condition), 'where'))
    }

    /** 查询全部 */
    async get(): Promise<GetResult> {
        return toGetResult(await executeRead(this.chain, 'get'))
    }

    /** 统计集合文档数 */
    async count(): Promise<CountResult> {
        return toCountResult(await executeRead(this.chain, 'count'))
    }

    /** 获取聚合管道 */
    aggregate(): AggregatePipeline {
        return new AggregatePipeline(toChain(call(this.chain, 'aggregate'), 'aggregate'))
    }
}
