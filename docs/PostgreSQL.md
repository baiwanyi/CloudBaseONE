# PostgreSQL SDK（`sdk/modules/pg`）

面向 Node 运行时（云函数、运维脚本、集成测试）的 PostgreSQL 直连封装，基于 `pg`（node-postgres）驱动。
它只负责**连接管理、参数化执行、事务、结果映射与错误归一**，不是 ORM、不生成业务 SQL、也不管理迁移。
物理位置在 `sdk/modules/` 下，但**不进入 `sdk/modules/index.ts` 聚合**：pg 是 Node 专用驱动，
混入主 barrel 会让 Webview 等浏览器侧产物在打包阶段拉入 `net`/`tls`。

> 与文档数据库的关系：业务数据仍按 [`database.md`](./database.md) 的约定走 pgdoc。
> 本 SDK 用于确需 SQL 语义的场景（运维脚本、批量数据修复、跨表分析与迁移作业）。
>
> **接入状态**：生产代码当前未使用本 SDK（业务数据全部走 pgdoc），`cloudbase/package.json` 的 `pg`
> 与 `@types/pg` 只为它的单测存在。`pg` 不在构建脚本的 `externalPackages` 中，一旦被函数引用会由
> esbuild 内联进 `index.js`（不进 `node_modules`）；当前生产代码未引用它，因此不进入部署包。
> `@types/pg` 是类型包，构建期不参与复制。保留它是为 SQL 运维场景预留，改动或升级 `pg` 时必须自行补验证。

## 1. 核心能力

| 能力 | 说明 |
|---|---|
| 连接池管理 | 按配置指纹在进程内共享 `pg.Pool`，引用计数归零才关闭；空闲池数量有上限 |
| 参数化查询 | 一律使用 `$1/$2` 占位符；`sql` 模板标签自动编号，值永不拼进 SQL 文本 |
| 结果映射 | 统一返回 `{ rows, rowCount, command, fields, durationMs }`，并提供单行/单值/受影响行数取值 |
| 事务处理 | 独占连接、成功 `COMMIT`、异常 `ROLLBACK`、`finally` 归还；支持隔离级别与只读 |
| 错误处理 | SQLSTATE 与系统错误归一为 `PgSdkError`，携带稳定错误码、分类与约束信息 |
| 可观测性 | 配置快照（脱敏）、池状态、健康检查、单次执行耗时 |

## 2. 公共 API

入口：`cloudbase/sdk/modules/pg`（独立 barrel，不经 CloudBase 主入口聚合）。
下文示例的导入路径按「业务文件位于 `cloudbase/<fn>/lib/`」书写，实际请按相对位置调整。

```ts
import { PgSdk, sql, identifier, isUniqueViolation, PgSdkError } from '../sdk/modules/pg'
```

### 2.1 方法一览

| 方法 | 签名 | 返回 |
|---|---|---|
| `PgSdk.create` | `(config: PgConfig) => PgSdk` | 持有连接池租约的实例 |
| `sdk.query` | `(text: string, params?: readonly unknown[])` 或 `(statement: PgStatement)` | `Promise<PgQueryResult<T>>` |
| `sdk.queryOne` | 同上 | `Promise<T \| null>`（无数据为 `null`，不抛错） |
| `sdk.queryValue` | 同上 | `Promise<V \| null>`（首行首列标量） |
| `sdk.execute` | 同上 | `Promise<PgMutationResult>`（`rowCount`/`command`/`durationMs`） |
| `sdk.transaction` | `(handler, options?) => Promise<T>` | 事务体返回值 |
| `sdk.healthCheck` | `() => Promise<PgHealthResult>` | 失败不抛错，经 `ok=false` 与 `error` 返回 |
| `sdk.settings` | getter | `PgSettingsSnapshot`（无密码/连接串） |
| `sdk.poolStats` | getter | `{ total, idle, waiting, expired, refCount }` |
| `sdk.close` | `() => Promise<void>` | 幂等；释放租约 |
| `PgSdk.shutdownAll` | static `() => Promise<void>` | 关闭进程内全部连接池 |
| `withPg` | `(config, handler) => Promise<T>` | 自动创建与释放，适合一次性脚本 |

### 2.2 参数约定

查询有两种等价形态：

```ts
// A. 文本 + 参数数组（手工编写占位符）
await sdk.query('SELECT id, email FROM users WHERE tenant_id = $1 AND status = $2', [tenantId, 'active'])

// B. 语句对象（可带预编译名称）
await sdk.query({ text: 'SELECT 1 AS ok', values: [] })
await sdk.query({ text: 'SELECT id FROM users WHERE id = $1', values: [id], name: 'user-by-id' })
```

约束：

1. 值只能经 `params`/`values` 传入；`text` 只放 SQL 结构与常量。
2. `values` 顺序必须与 `$1..$n` 对应；语句对象形态下再传 `params` 会抛 `PG_SYNTAX_ERROR`。
3. `queryOne` 不做行数校验：需要「有且仅有一行」时自行判断 `rowCount`。
4. 泛型 `query<T>` 只影响类型，不做运行时字段过滤（`T` 应如实描述 SELECT 的列）。

### 2.3 返回值结构

```ts
interface PgQueryResult<T> {
    rows: T[]            // 行数据（列名 -> 值）
    rowCount: number     // SELECT 为行数，写操作为受影响行数
    command: string      // 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'BEGIN' ...
    fields: PgField[]    // 列名、类型 OID、表/列 ID
    durationMs: number   // 客户端测得的往返耗时
}
```

`PgField` 为 `{ name, dataTypeId, tableId, columnId }`。需要把行转成 DTO 时用 `mapRows(rows, mapper)`，
或者直接 `query<UserRow>` + 字段改名。

## 3. 配置项与默认值

```ts
interface PgConfig {
    connectionString?: string
    host?: string
    port?: number
    user?: string
    password?: string | (() => string | Promise<string>)
    database?: string
    ssl?: boolean | PgSslConfig
    max?: number
    min?: number
    idleTimeoutMs?: number
    connectionTimeoutMs?: number
    statementTimeoutMs?: number
    queryTimeoutMs?: number
    applicationName?: string
    searchPath?: string
    allowExitOnIdle?: boolean
    keepAlive?: boolean
    transactionRetries?: number
    isProduction?: boolean
}
```

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `connectionString` | 无 | 完整 DSN；与 `host/database` 二选一，同时存在时以 DSN 为准 |
| `host` / `user` / `database` | 无 | 非 DSN 形态下三项必填 |
| `port` | `5432` | 1–65535 |
| `password` | 无 | 支持同步/异步函数，便于密钥轮换；禁止硬编码 |
| `ssl` | 无（由驱动决定） | `true` 或 `{ rejectUnauthorized, ca, cert, key }`；自签证书必须传 `ca` |
| `max` | `10` | 连接池上限 |
| `min` | `0` | 池内保底连接数 |
| `idleTimeoutMs` | `30000` | 空闲连接回收时间（映射 `idleTimeoutMillis`） |
| `connectionTimeoutMs` | `10000` | 建连超时，超时归一为 `PG_POOL_EXHAUSTED` |
| `statementTimeoutMs` | `15000` | 服务端语句超时（`statement_timeout`），超时 SQLSTATE `57014` |
| `queryTimeoutMs` | `20000` | 客户端查询超时（`query_timeout`） |
| `applicationName` | `cloudbase-pg-sdk` | 出现在 `pg_stat_activity`，便于定位来源 |
| `searchPath` | 无 | 仅允许字母数字下划线与逗号；以 `-c search_path=` 传给连接 |
| `allowExitOnIdle` | `true` | 池空闲时不阻止进程退出（云函数必需） |
| `keepAlive` | `true` | TCP keepAlive |
| `transactionRetries` | `0` | 仅串行化冲突/死锁重试；上限 5 |
| `isProduction` | `NODE_ENV === 'production'` | 生产模式错误消息通用化、剔除堆栈 |

校验在 `PgSdk.create` 阶段完成，任何非法项立即抛 `PG_CONFIG_INVALID`，不会带着错误配置建连。

## 4. 异常与错误码规范

所有数据库错误都会归一为 `PgSdkError`（业务异常在事务中原样透传）：

```ts
class PgSdkError extends Error {
    code: PgErrorCode
    category: PgErrorCategory
    sqlState?: string     // 原始 SQLSTATE，便于对 PostgreSQL 文档
    table?: string        // 约束/语法错误涉及的表
    constraint?: string    // 约束名
    toJSON(): PgErrorJSON  // 生产模式不含 stack
    static from(error, options?): PgSdkError
    static is(error): error is PgSdkError
}
```

| 错误码 | 分类 | SQLSTATE / 来源 | 典型处理 |
|---|---|---|---|
| `PG_CONFIG_INVALID` | config | 配置校验 | 修正配置，不重试 |
| `PG_CLIENT_CLOSED` | config | 实例已 close | 重新 `create()` |
| `PG_CONNECTION_FAILED` | connection | `08001`、`ECONNREFUSED`、`ENOTFOUND` | 检查网络/白名单，可退避重试 |
| `PG_CONNECTION_LOST` | connection | `08003`、`08006`、`ECONNRESET` | 重试或重建实例 |
| `PG_AUTH_FAILED` | permission | `28P01`、密码认证失败 | 修正凭证，不重试 |
| `PG_DATABASE_NOT_FOUND` | config | `3D000` | 修正库名 |
| `PG_TOO_MANY_CONNECTIONS` | connection | `53300` | 降低 `max` 或排查泄漏 |
| `PG_POOL_EXHAUSTED` | timeout | 获取连接超时 | 缩短事务、提高 `max` 或加超时 |
| `PG_QUERY_TIMEOUT` | timeout | `57014`、`ETIMEDOUT` | 优化查询或调大超时 |
| `PG_LOCK_NOT_AVAILABLE` | timeout | `55P03` | 缩短锁持有时间 |
| `PG_UNIQUE_VIOLATION` | constraint | `23505` | 幂等分支的标准判据 |
| `PG_FOREIGN_KEY_VIOLATION` | constraint | `23503` | 校验关联记录 |
| `PG_NOT_NULL_VIOLATION` | constraint | `23502` | 补必填字段 |
| `PG_CHECK_VIOLATION` | constraint | `23514` | 修正取值 |
| `PG_EXCLUSION_VIOLATION` | constraint | `23P01` | 业务规则冲突 |
| `PG_VALUE_TOO_LONG` | constraint | `22001` | 截断或放宽列长度 |
| `PG_SYNTAX_ERROR` | syntax | `42601`、SDK 入参校验 | 修正 SQL/入参，不重试 |
| `PG_UNDEFINED_TABLE` | syntax | `42P01` | 迁移未执行 |
| `PG_UNDEFINED_COLUMN` | syntax | `42703` | 列名或迁移版本不一致 |
| `PG_UNDEFINED_FUNCTION` | syntax | `42883` | 扩展未安装 |
| `PG_DATATYPE_MISMATCH` | syntax | `42804` | 参数类型与列类型不符 |
| `PG_PERMISSION_DENIED` | permission | `42501` | 授予权限 |
| `PG_SERIALIZATION_FAILURE` | transaction | `40001` | 事务整体重试 |
| `PG_DEADLOCK_DETECTED` | transaction | `40P01` | 事务整体重试，统一加锁顺序 |
| `PG_TRANSACTION_ABORTED` | transaction | `25P02` | 必须回滚后重试 |
| `PG_UNKNOWN` | unknown | 其它 | 记录日志并人工排查 |

重试语义：

- `isRetryablePgError(error)` 只对 `PG_SERIALIZATION_FAILURE` / `PG_DEADLOCK_DETECTED` 返回 `true`。
- 自动重试仅在 `transaction()` 边界生效（事务已回滚，重试不会产生重复写入）。
- 自动提交的单条写语句**永不**自动重试；幂等写入请用 `ON CONFLICT` 或 `isUniqueViolation`。

`isUniqueViolation(error)` 是唯一冲突判据，用于「已存在则跳过」分支。

## 5. 使用示例

### 5.1 创建、查询与释放

```ts
import { PgSdk } from '../sdk/modules/pg'

const sdk = PgSdk.create({
    connectionString: process.env.PG_DSN!, // 生产经配置注入，禁止硬编码
    max: 10,
    ssl: { rejectUnauthorized: true, ca: process.env.PG_CA },
})

const page = await sdk.query<{ id: string; email: string }>(
    'SELECT id, email FROM users WHERE tenant_id = $1 ORDER BY id LIMIT $2',
    [tenantId, 50],
)
console.log(page.rows, page.rowCount, page.durationMs)

await sdk.close()
```

### 5.2 `sql` 模板与动态标识符

```ts
import { identifier, sql } from '../sdk/modules/pg'

const table = identifier('cb_sessions') // 转义为 "cb_sessions"，入参必须是代码常量
const limit = 20

const rows = await sdk.query(
    sql`SELECT * FROM ${table} WHERE client_id = ${clientId} AND status = ${'active'} LIMIT ${limit}`,
)
// 实际 SQL：SELECT * FROM "cb_sessions" WHERE client_id = $1 AND status = $2 LIMIT $3
// values：[clientId, 'active', 20]
```

片段可嵌套并保持编号连续：

```ts
const where = sql`tenant_id = ${tenantId} AND status = ${'active'}`
const statement = sql`SELECT id FROM users WHERE ${where} ORDER BY created_at DESC`
```

### 5.3 单行、单值与写操作

```ts
const user = await sdk.queryOne<{ id: string; email: string }>('SELECT id, email FROM users WHERE id = $1', [id])
if (user === null) throw new Error('用户不存在')

const total = await sdk.queryValue<number>('SELECT count(*)::int FROM users WHERE tenant_id = $1', [tenantId])

const result = await sdk.execute('UPDATE users SET status = $1 WHERE tenant_id = $2', ['disabled', tenantId])
console.log(result.rowCount) // 受影响行数
```

### 5.4 事务与串行化重试

```ts
await sdk.transaction(
    async (tx) => {
        const account = await tx.queryOne<{ balance: string }>(
            'SELECT balance FROM accounts WHERE id = $1 FOR UPDATE',
            [fromId],
        )
        if (account === null || Number(account.balance) < amount) throw new Error('余额不足')

        await tx.execute('UPDATE accounts SET balance = balance - $1 WHERE id = $2', [amount, fromId])
        await tx.execute('UPDATE accounts SET balance = balance + $1 WHERE id = $2', [amount, toId])
    },
    { isolationLevel: 'serializable', retries: 2 },
)
```

事务内必须使用 `tx.*`：用 `sdk.query` 会另取一条连接，与事务连接互相不可见，极易死锁。

事务体抛出的业务 `Error` 会原样透传，不会被包装成 `PG_UNKNOWN`。

### 5.5 幂等写入

```ts
import { isUniqueViolation } from '../sdk/modules/pg'

try {
    await sdk.execute('INSERT INTO users (email) VALUES ($1)', [email])
} catch (error) {
    if (isUniqueViolation(error)) return { created: false }
    throw error
}

// 或直接 upsert
await sdk.execute(
    sql`INSERT INTO users (email, name) VALUES (${email}, ${name})
        ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name`,
)
```

### 5.6 健康检查与优雅退出

```ts
const health = await sdk.healthCheck()
if (!health.ok) console.error(health.error?.code, health.error?.message)

process.once('SIGTERM', () => {
    void PgSdk.shutdownAll()
})
```

### 5.7 一次性脚本

```ts
import { withPg } from '../sdk/modules/pg'

await withPg({ connectionString: dsn }, async (sdk) => {
    const rows = await sdk.query('SELECT id FROM orders WHERE created_at < $1', [cutoff])
    for (const row of rows.rows) {
        await sdk.execute('DELETE FROM orders WHERE id = $1', [row['id']])
    }
})
```

### 5.8 云函数中的单例

```ts
// 模块级创建，热实例复用同一连接池；不要在每次请求里 create + close
const sdk = PgSdk.create({ connectionString: config.pgDsn, max: 5 })

export async function main(event: unknown) {
    const rows = await sdk.query('SELECT 1 AS ok')
    return { ok: rows.rows[0]?.['ok'] === 1 }
}
```

## 6. 连接生命周期与资源释放

```
PgSdk.create(config)
      │  按配置指纹复用已有 Pool（refCount + 1），否则 new Pool（惰性建连）
      ▼
sdk.query(...)  ──►  pool.query  自动 checkout / release
      │
sdk.transaction(...) ──► pool.connect → BEGIN → tx.* → COMMIT/ROLLBACK → client.release()
      │
sdk.close()  ──►  refCount - 1；归零时 pool.end()，实例标记关闭，后续调用抛 PG_CLIENT_CLOSED
```

明确约定：

1. **必须释放**：`create()` 与 `close()` 成对出现。`withPg` 已封装这一对。
2. **实例不可复用**：`close()` 之后该实例永久失效，需要新实例请重新 `create()`。
3. **共享连接池**：同配置的多个实例共用同一个 Pool，`close()` 只减租约；引用计数归零才真正断开。
4. **查询自动归还**：`query/queryOne/queryValue/execute` 走 `pool.query`，异常也会归还连接。
5. **事务必须用 `transaction()`**：手动 `BEGIN` 无法保证异常路径归还连接；事务上下文只在该回调内有效。
6. **不要在请求级 create/close**：频繁开关池会退化成长连接抖动，热实例应复用模块级单例。
7. **进程退出前 `PgSdk.shutdownAll()`**：脚本与带优雅退出的服务应显式关闭；云函数依赖 `allowExitOnIdle` 自动 unref。
8. **池容量是进程级共享的**：`max` 按进程而非实例计算，多实例共用同一上限。

## 7. 类型转换注意事项

驱动默认解析规则如下，SDK 不做二次转换：

| PostgreSQL 类型 | 返回类型 | 说明 |
|---|---|---|
| `int2` / `int4` | `number` | 安全范围 |
| `int8` / `numeric` / `decimal` | `string` | 避免大整数与定点精度丢失，需要数字时显式转换 |
| `timestamp` / `timestamptz` | `Date` | 时区语义由列类型决定 |
| `json` / `jsonb` | `object` / `array` | 已是解析后的 JS 值 |
| `boolean` | `boolean` | |
| `bytea` | `Buffer` | |

需要 `count(*)` 得到数字时写 `count(*)::int`（示例 5.3 即此写法）。

## 8. 验证

- 单元测试：`__tests__/cloudbase/unit/pg-sdk.test.ts`，覆盖配置默认值与校验、SQLSTATE 归一、生产脱敏、
  模板标签编号、标识符转义，全部为纯函数断言，不连接数据库。
- 集成验证：需要真实实例时，按项目约定配置连接串后手工执行；不要把凭证写进仓库。

```bash
pnpm --dir cloudbase run test
pnpm --dir cloudbase run typecheck
```
