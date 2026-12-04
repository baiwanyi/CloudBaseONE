/**
 * PostgreSQL SDK 公共类型契约：配置项、查询结果、事务上下文与错误码枚举。
 * 复用约定：行结果统一以 Record<string, unknown> 为基线，业务侧用 query<T> 指定列形状；
 * 参数一律以 PgStatement 承载，占位符编号在渲染阶段统一生成。
 * 关键约束：配置快照不得回传密码与连接串原文；行映射不做隐式类型转换，int8/numeric 仍为字符串。
 */

/** 单行结果：列名到值的映射 */
export type PgRow = Record<string, unknown>

/** 查询参数集合：值经 $1/$2 占位符传递，禁止拼进 SQL 文本 */
export type PgQueryParams = readonly unknown[]

/** SSL 连接配置：云数据库自签证书场景需显式传 ca */
export interface PgSslConfig {
    /** 是否校验服务端证书，生产环境必须为 true */
    rejectUnauthorized?: boolean
    /** CA 证书 PEM 内容 */
    ca?: string
    /** 客户端证书 PEM 内容（双向认证） */
    cert?: string
    /** 客户端私钥 PEM 内容（双向认证） */
    key?: string
}

/** SDK 配置：所有字段可选，未提供项取 PG_DEFAULT_CONFIG 的默认值 */
export interface PgConfig {
    /** 完整连接串；与 host/database 二选一，同时提供时以连接串为准 */
    connectionString?: string
    /** 主机地址 */
    host?: string
    /** 端口，默认 5432 */
    port?: number
    /** 用户名 */
    user?: string
    /** 密码；可传同步/异步取值函数以支持密钥轮换，禁止硬编码 */
    password?: string | (() => string | Promise<string>)
    /** 数据库名 */
    database?: string
    /** SSL 开关或详细配置 */
    ssl?: boolean | PgSslConfig
    /** 连接池上限，默认 10 */
    max?: number
    /** 连接池保底连接数，默认 0 */
    min?: number
    /** 空闲连接回收毫秒数，默认 30000 */
    idleTimeoutMs?: number
    /** 建立连接超时毫秒数，默认 10000 */
    connectionTimeoutMs?: number
    /** 服务端语句超时毫秒数，默认 15000 */
    statementTimeoutMs?: number
    /** 客户端查询超时毫秒数，默认 20000 */
    queryTimeoutMs?: number
    /** 应用名，出现在 pg_stat_activity，默认 cloudbase-pg-sdk */
    applicationName?: string
    /** 连接建立后的 search_path，仅允许字母数字下划线与逗号 */
    searchPath?: string
    /** 池空闲时是否允许进程退出，默认 true（云函数必需） */
    allowExitOnIdle?: boolean
    /** TCP keepAlive，默认 true */
    keepAlive?: boolean
    /** 事务串行化冲突自动重试次数，默认 0（写操作默认不重试） */
    transactionRetries?: number
    /** 生产模式：错误消息与堆栈对外脱敏，默认取 NODE_ENV */
    isProduction?: boolean
}

/** 归一化后的内部配置：默认值已合并、字段已校验 */
export interface ResolvedPgConfig {
    readonly connectionString?: string
    readonly host?: string
    readonly port: number
    readonly user?: string
    readonly password?: string | (() => string | Promise<string>)
    readonly database?: string
    readonly ssl?: boolean | PgSslConfig
    readonly max: number
    readonly min: number
    readonly idleTimeoutMs: number
    readonly connectionTimeoutMs: number
    readonly statementTimeoutMs: number
    readonly queryTimeoutMs: number
    readonly applicationName: string
    readonly searchPath?: string
    readonly allowExitOnIdle: boolean
    readonly keepAlive: boolean
    readonly transactionRetries: number
    readonly isProduction: boolean
}

/** 对外可观测的配置快照：不含密码、证书与连接串原文 */
export interface PgSettingsSnapshot {
    readonly source: 'connectionString' | 'fields'
    readonly host?: string
    readonly port: number
    readonly database?: string
    readonly user?: string
    readonly applicationName: string
    readonly max: number
    readonly min: number
    readonly idleTimeoutMs: number
    readonly connectionTimeoutMs: number
    readonly statementTimeoutMs: number
    readonly queryTimeoutMs: number
    readonly transactionRetries: number
    readonly isSslEnabled: boolean
}

/** 结果列元信息（精简自底层 FieldDef） */
export interface PgField {
    readonly name: string
    readonly dataTypeId: number
    readonly tableId: number
    readonly columnId: number
}

/** 查询结果：行数据、行数、命令类型、列元信息与耗时 */
export interface PgQueryResult<T extends PgRow = PgRow> {
    readonly rows: T[]
    readonly rowCount: number
    readonly command: string
    readonly fields: PgField[]
    readonly durationMs: number
}

/** 写操作结果：不返回行数据 */
export interface PgMutationResult {
    readonly rowCount: number
    readonly command: string
    readonly durationMs: number
}

/** 参数化语句：text 为含 $n 占位符的 SQL，values 与占位符顺序一一对应 */
export interface PgStatement {
    readonly text: string
    readonly values: PgQueryParams
    /** 预编译语句名称；同一连接上复用可跳过解析，留空则每次解析 */
    readonly name?: string
}

/** 事务隔离级别（对应 SQL 标准名称） */
export type PgIsolationLevel = 'read committed' | 'repeatable read' | 'serializable'

/** 事务选项 */
export interface PgTransactionOptions {
    /** 隔离级别，默认沿用数据库默认（通常 read committed） */
    isolationLevel?: PgIsolationLevel
    /** 只读事务，可让数据库跳过部分写路径校验 */
    readOnly?: boolean
    /** 可延迟只读事务（需 serializable + readOnly） */
    deferrable?: boolean
    /** 覆盖配置中的重试次数；仅串行化冲突/死锁会重试 */
    retries?: number
}

/** 事务上下文：绑定同一连接，方法签名与 PgSdk 查询方法保持一致 */
export interface PgTransactionContext {
    query<T extends PgRow = PgRow>(text: string, params?: PgQueryParams): Promise<PgQueryResult<T>>
    query<T extends PgRow = PgRow>(statement: PgStatement): Promise<PgQueryResult<T>>
    queryOne<T extends PgRow = PgRow>(text: string, params?: PgQueryParams): Promise<T | null>
    queryOne<T extends PgRow = PgRow>(statement: PgStatement): Promise<T | null>
    queryValue<V = unknown>(text: string, params?: PgQueryParams): Promise<V | null>
    queryValue<V = unknown>(statement: PgStatement): Promise<V | null>
    execute(text: string, params?: PgQueryParams): Promise<PgMutationResult>
    execute(statement: PgStatement): Promise<PgMutationResult>
}

/** 连接池运行状态 */
export interface PgPoolStats {
    readonly total: number
    readonly idle: number
    readonly waiting: number
    readonly expired: number
    /** 当前共享该连接池的 PgSdk 实例数 */
    readonly refCount: number
}

/** 健康检查结果：失败不抛错，经 ok=false 与 error 返回 */
export interface PgHealthResult {
    readonly ok: boolean
    readonly latencyMs: number
    readonly serverVersion?: string
    readonly error?: PgErrorJSON
}

/** 错误分类：决定上层的重试策略与 HTTP 状态映射 */
export type PgErrorCategory =
    | 'config'
    | 'connection'
    | 'timeout'
    | 'constraint'
    | 'syntax'
    | 'permission'
    | 'transaction'
    | 'unknown'

/** 错误码枚举：SDK 自身错误与 PostgreSQL SQLSTATE 的稳定映射 */
export type PgErrorCode =
    | 'PG_CONFIG_INVALID'
    | 'PG_CLIENT_CLOSED'
    | 'PG_CONNECTION_FAILED'
    | 'PG_CONNECTION_LOST'
    | 'PG_AUTH_FAILED'
    | 'PG_DATABASE_NOT_FOUND'
    | 'PG_TOO_MANY_CONNECTIONS'
    | 'PG_POOL_EXHAUSTED'
    | 'PG_QUERY_TIMEOUT'
    | 'PG_LOCK_NOT_AVAILABLE'
    | 'PG_UNIQUE_VIOLATION'
    | 'PG_FOREIGN_KEY_VIOLATION'
    | 'PG_NOT_NULL_VIOLATION'
    | 'PG_CHECK_VIOLATION'
    | 'PG_EXCLUSION_VIOLATION'
    | 'PG_VALUE_TOO_LONG'
    | 'PG_SYNTAX_ERROR'
    | 'PG_UNDEFINED_TABLE'
    | 'PG_UNDEFINED_COLUMN'
    | 'PG_UNDEFINED_FUNCTION'
    | 'PG_DATATYPE_MISMATCH'
    | 'PG_PERMISSION_DENIED'
    | 'PG_SERIALIZATION_FAILURE'
    | 'PG_DEADLOCK_DETECTED'
    | 'PG_TRANSACTION_ABORTED'
    | 'PG_UNKNOWN'

/** 对外错误结构：生产模式不含堆栈 */
export interface PgErrorJSON {
    readonly code: PgErrorCode
    readonly category: PgErrorCategory
    readonly message: string
    readonly sqlState?: string
    readonly table?: string
    readonly constraint?: string
    readonly stack?: string
}

/** 行映射函数：把数据库行转换为业务 DTO */
export type PgRowMapper<T> = (row: PgRow) => T
