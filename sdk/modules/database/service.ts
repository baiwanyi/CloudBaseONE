/**
 * 数据库服务门面：持有底层 database 实例，提供集合入口、操作符工厂与事务入口。
 * 复用约定：链式句柄经独立文件实现，本文件只做实例持有与顶层能力分发。
 * 关键约束：写操作不自动重试；事务上下文仅在回调内有效；参数校验统一走 guard。
 */
import { call, toChain } from './chain'
import { CollectionHandle } from './collection-handle'
import { validateCollectionName } from './guard'
import { TransactionScope } from './transaction-scope'
import type { CloudBaseApp } from '../../core'
import type { QueryOperator, TransactionOptions, UpdateOperator } from '../../types'
import type { Chain } from './chain'
import { CloudBaseSdkError, isFunction, isRecord } from '../../core'

/** 正则表达式最大长度：防止用户可控 pattern 触发服务端灾难性回溯 */
const MAX_REGEXP_PATTERN_LENGTH = 512

/** 数据库服务门面 */
export class DatabaseService {
    private readonly app: CloudBaseApp
    private databaseChain: Chain | null = null

    constructor(app: CloudBaseApp) {
        this.app = app
    }

    /** 获取底层数据库实例，惰性缓存避免重复构造 */
    get raw(): Chain {
        if (this.databaseChain === null) {
            this.databaseChain = toChain(this.app.raw.database(), 'database')
        }
        return this.databaseChain
    }

    /** 获取集合引用 */
    collection(name: string): CollectionHandle {
        validateCollectionName(name)
        return new CollectionHandle(toChain(call(this.raw, 'collection', name), 'collection'))
    }

    /** 创建集合（已存在时由底层报错） */
    async createCollection(name: string): Promise<void> {
        validateCollectionName(name)
        if (!isFunction(this.raw['createCollection'])) {
            throw new CloudBaseSdkError('DB_CREATE_COLLECTION_UNAVAILABLE', 'database', '当前 SDK 不支持 createCollection')
        }
        await Promise.resolve(call(this.raw, 'createCollection', name))
    }

    /** 生成查询比较操作符（eq/neq/lt/lte/gt/gte） */
    compare(operator: QueryOperator, value: unknown): unknown {
        return this.invokeCommand(operator, [value])
    }

    /** 生成字段更新操作符（inc/mul/push/pull/remove/set） */
    fieldUpdate(operator: UpdateOperator, value?: unknown): unknown {
        return this.invokeCommand(operator, value === undefined ? [] : [value])
    }

    /** 获取命令操作符工厂 */
    command(): Chain {
        const command = this.raw['command']
        if (!isRecord(command)) {
            throw new CloudBaseSdkError('DB_COMMAND_UNAVAILABLE', 'database', '当前 SDK 不支持 command 操作符')
        }
        return command
    }

    /** 在 command 工厂上调用操作符，缺失时给出明确错误 */
    private invokeCommand(operator: string, args: unknown[]): unknown {
        const command = this.command()
        const fn = command[operator]
        if (!isFunction(fn)) {
            throw new CloudBaseSdkError(
                `DB_COMMAND_NOT_SUPPORTED:${operator}`,
                'database',
                `当前 SDK 不支持 command.${operator}`,
            )
        }
        return Reflect.apply(fn, command, args)
    }

    /** 获取正则操作符 */
    regexp(pattern: string, options?: string): unknown {
        if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_REGEXP_PATTERN_LENGTH) {
            throw new CloudBaseSdkError(
                'DB_REGEXP_INVALID', 'database',
                `正则表达式长度必须在 1-${String(MAX_REGEXP_PATTERN_LENGTH)} 之间`,
            )
        }
        const raw = this.raw
        const regexp = raw['RegExp']
        if (!isFunction(regexp)) {
            throw new CloudBaseSdkError('DB_REGEXP_UNAVAILABLE', 'database', '当前 SDK 不支持 RegExp 操作符')
        }
        return Reflect.apply(regexp, raw, [{ regexp: pattern, ...(options ? { options } : {}) }])
    }

    /** 获取服务端时间操作符 */
    serverDate(offset?: number): unknown {
        const raw = this.raw
        const serverDate = raw['serverDate']
        if (!isFunction(serverDate)) {
            throw new CloudBaseSdkError('DB_SERVERDATE_UNAVAILABLE', 'database', '当前 SDK 不支持 serverDate 操作符')
        }
        return Reflect.apply(serverDate, raw, [offset === undefined ? undefined : { offset }])
    }

    /** 执行事务：回调内通过 TransactionScope 操作集合 */
    async runTransaction<T>(
        handler: (transaction: TransactionScope) => Promise<T>,
        options?: TransactionOptions,
    ): Promise<T> {
        const raw = this.raw
        const runTransaction = raw['runTransaction']
        if (!isFunction(runTransaction)) {
            throw new CloudBaseSdkError('DB_TRANSACTION_UNAVAILABLE', 'database', '当前 SDK 不支持 runTransaction')
        }
        const times = options?.times ?? 3
        if (!Number.isInteger(times) || times < 0) {
            throw new CloudBaseSdkError('DB_TRANSACTION_INVALID', 'database', '事务重试次数必须为非负整数')
        }
        const wrapped = async (transaction: unknown): Promise<T> => {
            const scope = new TransactionScope(toChain(transaction, 'transaction'))
            try {
                return await handler(scope)
            } finally {
                scope.invalidate()
            }
        }
        const result: unknown = await Promise.resolve(Reflect.apply(runTransaction, raw, [wrapped, times]))
        return result as T
    }
}
