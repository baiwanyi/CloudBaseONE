/**
 * 聚合管道门面：按官方链式阶段组装，end() 取结果。
 * 复用约定：阶段值经结构预算校验后原样透传，SDK 新增阶段可经 raw 扩展。
 * 关键约束：聚合表达式天然使用 $expr/$lookup 等键，不套用查询操作符黑名单。
 */
import { call, toChain } from './chain'
import { sanitizeLimit, sanitizeSkip, validateAggregateStructure } from './guard'
import { executeAggregateEnd, toAggregateResult } from './operations'
import type { AggregateResult, AggregateStage, QueryCondition } from '../../types'
import type { Chain } from './chain'
import { CloudBaseSdkError } from '../../core'

export class AggregatePipeline {
    private readonly chain: Chain

    constructor(chain: Chain) {
        this.chain = chain
    }

    /** 底层聚合对象，用于官方新增阶段的扩展调用 */
    get raw(): Chain {
        return this.chain
    }

    /** 追加一个聚合阶段 */
    private next(stage: AggregateStage, value: unknown): AggregatePipeline {
        return new AggregatePipeline(toChain(call(this.chain, stage, value), stage))
    }

    /** 过滤阶段 */
    match(condition: QueryCondition): AggregatePipeline {
        validateAggregateStructure(condition)
        return this.next('match', condition)
    }

    /** 分组阶段（_id 为分组键，其余为聚合表达式） */
    group(spec: Record<string, unknown>): AggregatePipeline {
        validateAggregateStructure(spec)
        return this.next('group', spec)
    }

    /** 排序阶段：值只能为 1（升序）或 -1（降序） */
    sort(spec: Record<string, 1 | -1>): AggregatePipeline {
        validateAggregateStructure(spec)
        return this.next('sort', spec)
    }

    /** 字段裁剪阶段 */
    project(spec: Record<string, unknown>): AggregatePipeline {
        validateAggregateStructure(spec)
        return this.next('project', spec)
    }

    /** 限制输出条数 */
    limit(value: number): AggregatePipeline {
        return this.next('limit', sanitizeLimit(value))
    }

    /** 跳过条数 */
    skip(value: number): AggregatePipeline {
        return this.next('skip', sanitizeSkip(value))
    }

    /** 关联查询阶段 */
    lookup(options: Record<string, unknown>): AggregatePipeline {
        validateAggregateStructure(options)
        return this.next('lookup', options)
    }

    /** 展开数组阶段 */
    unwind(options: string | Record<string, unknown>): AggregatePipeline {
        if (typeof options === 'object' && options !== null && !Array.isArray(options)) {
            validateAggregateStructure(options)
        }
        return this.next('unwind', options)
    }

    /** 增加计算字段阶段 */
    addFields(fields: Record<string, unknown>): AggregatePipeline {
        validateAggregateStructure(fields)
        return this.next('addFields', fields)
    }

    /** 计数阶段 */
    count(field: string): AggregatePipeline {
        if (field.trim().length === 0) {
            throw new CloudBaseSdkError('DB_INVALID_AGGREGATE', 'database', 'count 字段名不能为空')
        }
        return this.next('count', field)
    }

    /** 执行聚合管道 */
    async end<T extends Record<string, unknown> = Record<string, unknown>>(): Promise<AggregateResult<T>> {
        return toAggregateResult<T>(await executeAggregateEnd(this.chain))
    }
}
