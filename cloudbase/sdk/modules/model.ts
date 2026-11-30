/**
 * CloudBase 数据模型服务：按模型名获取 CRUD 操作集合，统一过滤、分页与结果归一化。
 * 复用约定：模型集合由 app.models 提供，所有操作经 withRetry 包装并校验模型存在。
 * 关键约束：模型不存在抛 Error；未知返回先落 unknown 再收窄，禁止信任宽松声明。
 */
import type { CloudBaseApp } from '../core'
import type { ModelAffectedResult, ModelFilter, ModelListResult } from '../types'
import { invokeMethod, isRecord, toPaginatedList, unwrapResponse, withRetry } from '../core'

/** 单模型操作集合 */
export interface ModelOperations {
    get(params: { filter?: ModelFilter; id?: string }): Promise<Record<string, unknown> | null>
    list(params?: ModelFilter): Promise<ModelListResult>
    add(data: Record<string, unknown>): Promise<Record<string, unknown>>
    createMany(data: Array<Record<string, unknown>>): Promise<ModelListResult>
    update(params: { filter?: ModelFilter; data: Record<string, unknown> }): Promise<ModelAffectedResult>
    upsert(data: Record<string, unknown>): Promise<Record<string, unknown>>
    delete(params: { filter?: ModelFilter }): Promise<ModelAffectedResult>
}

/** 模型服务门面 */
export class ModelService {
    private readonly app: CloudBaseApp

    constructor(app: CloudBaseApp) {
        this.app = app
    }

    /**
     * 按名称获取模型操作集合。
     * @param name 模型名称
     * @returns 模型操作集合
     * @throws 模型不存在时抛出 Error
     */
    get(name: string): ModelOperations {
        const models = this.app.raw.models
        if (!isRecord(models)) {
            throw new Error('当前 SDK 不支持数据模型能力')
        }
        const operations = models[name]
        if (!isRecord(operations)) {
            throw new Error(`数据模型 "${name}" 不存在，请先在控制台创建`)
        }
        return createOperations(operations)
    }
}

/** 从底层模型对象创建类型安全的操作集合 */
function createOperations(operations: Record<string, unknown>): ModelOperations {
    const call = async (method: string, ...args: unknown[]): Promise<unknown> => {
        const response: unknown = await withRetry(() =>
            Promise.resolve(invokeMethod(operations, method, args, {
                code: 'MODEL_METHOD_NOT_SUPPORTED',
                category: 'database',
            })),
        )
        return unwrapResponse(response, 'database')
    }

    const get = async (params: { filter?: ModelFilter; id?: string }): Promise<Record<string, unknown> | null> => {
        const result: unknown = await call('get', params)
        if (isRecord(result)) {
            if (isRecord(result['data'])) return result['data']
            if (Array.isArray(result['data'])) {
                const first: unknown = result['data'][0]
                return isRecord(first) ? first : null
            }
        }
        return null
    }
    const list = async (params?: ModelFilter): Promise<ModelListResult> => {
        const result: unknown = await call('list', params ?? {})
        return toListResult(result)
    }
    const add = async (data: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const result: unknown = await call('add', data)
        return isRecord(result) && isRecord(result['data']) ? result['data'] : {}
    }
    const createMany = async (data: Array<Record<string, unknown>>): Promise<ModelListResult> => {
        const result: unknown = await call('createMany', data)
        return toListResult(result)
    }
    const update = async (params: { filter?: ModelFilter; data: Record<string, unknown> }): Promise<ModelAffectedResult> => {
        const result: unknown = await call('update', params)
        return toAffected(result)
    }
    const upsert = async (data: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const result: unknown = await call('upsert', data)
        return isRecord(result) && isRecord(result['data']) ? result['data'] : {}
    }
    const remove = async (params: { filter?: ModelFilter }): Promise<ModelAffectedResult> => {
        const result: unknown = await call('delete', params)
        return toAffected(result)
    }
    return { get, list, add, createMany, update, upsert, delete: remove }
}

/** 归一化列表结果 */
function toListResult(result: unknown): ModelListResult {
    return toPaginatedList<ModelListResult>(result, ['total', 'pageSize', 'pageNumber'])
}

/** 归一化受影响条数 */
function toAffected(result: unknown): ModelAffectedResult {
    if (!isRecord(result)) return { affected: 0 }
    const affected = result['affected']
    return { affected: typeof affected === 'number' ? affected : 0 }
}
