/**
 * 文档引用：封装单文档读取、覆盖写入、局部更新、删除与实时监听。
 * 复用约定：写入载荷统一经 guard 校验，读写经 operations 归一。
 * 关键约束：载荷不得包含 _id/_openid；写操作不自动重试。
 */
import { call, toChain } from './chain'
import { validateProjection, validateWriteData } from './guard'
import { createRealtimeListener } from './listener'
import { executeRead, executeWrite, toGetResult, toRemoveResult, toSetResult, toUpdateResult } from './operations'
import type {
    GetResult,
    RealtimeListener,
    RealtimeWatchOptions,
    RemoveResult,
    SetResult,
    UpdateResult,
} from '../../types'
import type { Chain } from './chain'

export class DocumentHandle {
    private readonly chain: Chain

    constructor(chain: Chain) {
        this.chain = chain
    }

    /** 底层文档对象 */
    get raw(): Chain {
        return this.chain
    }

    /** 指定返回字段 */
    field(projection: Record<string, boolean | 0 | 1>): DocumentHandle {
        validateProjection(projection)
        return new DocumentHandle(toChain(call(this.chain, 'field', projection), 'field'))
    }

    /** 读取文档，不存在返回空数组 */
    async get(): Promise<GetResult> {
        return toGetResult(await executeRead(this.chain, 'get'))
    }

    /** 覆盖写入（不存在则创建） */
    async set(data: Record<string, unknown>): Promise<SetResult> {
        validateWriteData(data)
        return toSetResult(await executeWrite(this.chain, 'set', data))
    }

    /** 局部更新 */
    async update(data: Record<string, unknown>): Promise<UpdateResult> {
        validateWriteData(data)
        return toUpdateResult(await executeWrite(this.chain, 'update', data))
    }

    /** 删除文档 */
    async remove(): Promise<RemoveResult> {
        return toRemoveResult(await executeWrite(this.chain, 'remove'))
    }

    /** 实时监听单个文档 */
    watch<T = Record<string, unknown>>(options: RealtimeWatchOptions<T>): RealtimeListener {
        return createRealtimeListener(this.chain, options)
    }
}
