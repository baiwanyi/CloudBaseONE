/**
 * 参数化 SQL 构造工具：模板标签、片段拼接与标识符转义。
 * 复用约定：业务侧优先用 sql 标签把值送进 values，占位符编号由渲染阶段统一生成；
 * 需要动态表名/列名时用 identifier()，其入参必须是代码内常量而非用户输入。
 * 关键约束：raw() 仅用于拼接常量 SQL（如固定排序子句），不得把外部字符串交给它；
 * 模板值永远走 $n 参数，渲染过程不做字符串插值，从根源上避免 SQL 注入。
 */
import { PgSdkError } from './errors'
import type { PgQueryParams, PgStatement } from './types'

/** 占位参数：渲染时被替换为 $n 并推入 values */
class SqlParam {
    readonly value: unknown

    constructor(value: unknown) {
        this.value = value
    }
}

/** 片段内部块：纯文本、占位参数或嵌套片段 */
type SqlChunk = string | SqlParam | SqlFragment

/** 合法标识符段：字母或下划线开头，可含数字与 $ */
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]*$/u

/** 参数化 SQL 片段：持有文本块与参数序列，按需渲染为 PgStatement */
export class SqlFragment {
    private readonly chunks: readonly SqlChunk[]
    private cached: PgStatement | null = null

    constructor(chunks: readonly SqlChunk[]) {
        this.chunks = chunks
    }

    /** 渲染后的 SQL 文本（占位符从 $1 开始连续编号） */
    get text(): string {
        return this.toStatement().text
    }

    /** 渲染后的参数数组，顺序与占位符一致 */
    get values(): PgQueryParams {
        return this.toStatement().values
    }

    /** 渲染为可直接执行的语句对象，同一片段只渲染一次 */
    toStatement(): PgStatement {
        if (this.cached === null) {
            const values: unknown[] = []
            const text = this.render(values)
            this.cached = { text, values }
        }
        return this.cached
    }

    /** 递归渲染：嵌套片段与父片段共享同一 values 数组，编号天然连续 */
    private render(values: unknown[]): string {
        let text = ''
        for (const chunk of this.chunks) {
            if (typeof chunk === 'string') {
                text += chunk
                continue
            }
            if (chunk instanceof SqlParam) {
                values.push(chunk.value)
                text += `$${String(values.length)}`
                continue
            }
            text += chunk.render(values)
        }
        return text
    }
}

/**
 * 模板标签：把插值转成参数占位符。
 * @param strings 模板静态部分
 * @param values 插值序列；SqlFragment 会被内联，其余按参数处理
 * @returns SQL 片段
 */
export function sql(strings: TemplateStringsArray, ...values: readonly unknown[]): SqlFragment {
    const chunks: SqlChunk[] = []
    for (let index = 0; index < strings.length; index += 1) {
        const part = strings[index]
        if (part !== undefined && part.length > 0) chunks.push(part)
        if (index >= values.length) continue
        const value = values[index]
        chunks.push(value instanceof SqlFragment ? value : new SqlParam(value))
    }
    return new SqlFragment(chunks)
}

/**
 * 拼接多个片段。
 * @param fragments 待拼接片段
 * @param separator 分隔符，默认 ", "
 * @returns 新片段
 */
export function join(fragments: readonly SqlFragment[], separator = ', '): SqlFragment {
    const chunks: SqlChunk[] = []
    fragments.forEach((fragment, index) => {
        if (index > 0 && separator.length > 0) chunks.push(separator)
        chunks.push(fragment)
    })
    return new SqlFragment(chunks)
}

/**
 * 原样嵌入常量 SQL 文本。
 * @param text 代码内固定的 SQL 片段（禁止传入用户输入）
 * @returns SQL 片段
 */
export function raw(text: string): SqlFragment {
    return new SqlFragment([text])
}

/**
 * 转义标识符：按点号分段加双引号，仅接受白名单字符。
 * @param name 表名/列名/schema.table 形态的常量名称
 * @returns 已转义的标识符文本
 * @throws PgSdkError 名称为空或含白名单外字符时抛出 PG_SYNTAX_ERROR
 */
export function escapeIdentifier(name: string): string {
    const trimmed = name.trim()
    if (trimmed.length === 0) {
        throw new PgSdkError('PG_SYNTAX_ERROR', 'syntax', '标识符不能为空')
    }
    return trimmed
        .split('.')
        .map((part) => {
            if (part === '*') return '*'
            if (!IDENTIFIER_PATTERN.test(part)) {
                throw new PgSdkError('PG_SYNTAX_ERROR', 'syntax', `非法标识符：${part}`)
            }
            return `"${part}"`
        })
        .join('.')
}

/**
 * 生成已转义的标识符片段。
 * @param name 代码内常量表名或列名
 * @returns SQL 片段
 */
export function identifier(name: string): SqlFragment {
    return raw(escapeIdentifier(name))
}

/**
 * 归一化查询入参为语句对象。
 * @param input SQL 文本或语句对象（含 sql 标签产物）
 * @param params 文本形态下的参数值
 * @returns 归一化语句
 * @throws PgSdkError SQL 为空或 statement 形态重复传参时抛出 PG_SYNTAX_ERROR
 */
export function toPgStatement(input: string | PgStatement, params?: PgQueryParams): PgStatement {
    if (typeof input === 'string') {
        if (input.trim().length === 0) {
            throw new PgSdkError('PG_SYNTAX_ERROR', 'syntax', 'SQL 文本不能为空')
        }
        return { text: input, values: params ?? [] }
    }
    if (params !== undefined) {
        throw new PgSdkError('PG_SYNTAX_ERROR', 'syntax', 'statement 形态不得再传 params，请写入 values')
    }
    if (input.text.trim().length === 0) {
        throw new PgSdkError('PG_SYNTAX_ERROR', 'syntax', 'SQL 文本不能为空')
    }
    return input
}
