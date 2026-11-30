/**
 * 查询结果映射：把 pg 原始结果收敛为稳定 DTO，并提供单行/单值便捷取值。
 * 复用约定：所有查询方法经本模块转换，保证 rows/rowCount/command/fields/durationMs 结构一致；
 * 业务侧用 query<T> 指定列形状，需要 DTO 转换时用 mapRows 显式映射。
 * 关键约束：不做隐式类型转换——int8、numeric、decimal 仍以字符串返回，避免大整数精度丢失。
 */
import type { PgField, PgMutationResult, PgQueryResult, PgRow, PgRowMapper } from './types'
import type { FieldDef, QueryResult } from 'pg'

/**
 * 转换列元信息。
 * @param field pg 原始列定义
 * @returns 精简后的列元信息
 */
export function toPgField(field: FieldDef): PgField {
    return {
        name: field.name,
        dataTypeId: field.dataTypeID,
        tableId: field.tableID,
        columnId: field.columnID,
    }
}

/**
 * 转换查询结果。
 * @param result pg 原始结果
 * @param durationMs 客户端测得的耗时
 * @returns 稳定结构的查询结果
 */
export function toPgQueryResult<T extends PgRow>(result: QueryResult<T>, durationMs: number): PgQueryResult<T> {
    return {
        rows: result.rows,
        rowCount: result.rowCount ?? result.rows.length,
        command: result.command,
        fields: result.fields.map(toPgField),
        durationMs,
    }
}

/**
 * 转换写操作结果。
 * @param result pg 原始结果
 * @param durationMs 客户端测得的耗时
 * @returns 受影响行数、命令类型与耗时
 */
export function toPgMutationResult(result: QueryResult<PgRow>, durationMs: number): PgMutationResult {
    return {
        rowCount: result.rowCount ?? result.rows.length,
        command: result.command,
        durationMs,
    }
}

/**
 * 行映射：把数据库行转换为业务 DTO。
 * @param rows 数据库行
 * @param mapper 行转换函数
 * @returns 转换后的 DTO 数组
 */
export function mapRows<T>(rows: readonly PgRow[], mapper: PgRowMapper<T>): T[] {
    return rows.map(mapper)
}

/**
 * 取首行。
 * @param rows 行数组
 * @returns 首行；无数据时为 null
 */
export function firstRow<T extends PgRow>(rows: readonly T[]): T | null {
    return rows[0] ?? null
}

/**
 * 取首行首列值。
 * @param result 查询结果
 * @returns 标量值；无行或无列时为 null
 */
export function firstValue<V>(result: PgQueryResult): V | null {
    const row = result.rows[0]
    if (row === undefined) return null
    const field = result.fields[0]
    const value = field === undefined ? Object.values(row)[0] : row[field.name]
    return value === undefined ? null : value as V
}
