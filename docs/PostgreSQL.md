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

## 9. 持久化 Store

`sdk/modules/pg/store` 提供基于单表 JSONB 的命名空间键值 Store，供中间件的幂等/熔断/配额、设备失败锁定、小程序令牌与定时任务调度直接复用。建表语句由 `buildPgKvSchemaSql()` 生成，由迁移流程执行（Store 运行时不做 DDL）：

```sql
CREATE TABLE IF NOT EXISTS "cloudbaseone_kv" (
    namespace TEXT NOT NULL,
    id TEXT NOT NULL,
    data JSONB NOT NULL,
    expire_at BIGINT,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (namespace, id)
);
CREATE INDEX IF NOT EXISTS "cloudbaseone_kv_expire_idx"
    ON "cloudbaseone_kv" (expire_at) WHERE expire_at IS NOT NULL;
```

```ts
import { createPgKvStore, createPgQuotaStore, createPgTaskLockStore } from 'cloudbaseone/sdk/pg'

const kv = createPgKvStore({ executor: pg })
const quotaStore = createPgQuotaStore(kv, 'quota')
const taskLockStore = createPgTaskLockStore(kv, 'scheduler')
```

- `executor` 可传 `PgSdk` 或事务上下文；同一事务内操作共享连接与原子性。
- 适配器：`createPgIdempotencyStore`、`createPgCircuitStore`、`createPgQuotaStore`、`createPgLockoutStore`、`createPgAccessTokenStore`、`createPgTaskLockStore`，以及分布式固定窗口限流 `createPgWindowLimiter(kv, { namespace, windowMs, limit, now? })`。
- 过期语义：`get` 与所有条件更新自动忽略 `expire_at <= now` 的记录；`insert` 在记录不存在或已过期时创建/接管；`removeExpired(limit)` 按批清理。
- 同步过期列：适配器从写入记录/补丁的 `expireAt` 字段（数字或 null）同步 `expire_at` 列；未携带该字段时不改动原列。
- 安全约束：所有值走 `$n` 参数；表名经 `escapeIdentifier` 校验；字段名必须匹配 `^[A-Za-z_][A-Za-z0-9_]*$` 后再作为参数传入 JSONB 函数；`replaceWhere` 为条件合并写入，保留原记录其他字段。

## 10. 迁移约定与本地校验

- 迁移执行走官方 `tcb db pg migration`（`up -e <envId> [--dry-run] [--include-all]`、`fetch [version]`、`list -e <envId>`）或 MCP `managePgDatabase`（`planMigration` / `applyMigration` / `listMigrations` 等）；框架不代执行云端迁移。
- 迁移目录统一为 `cloudbase/migrations`（相对项目根）：官方 CLI 默认目录与 MCP `applyMigration` 自动写入路径均为 `<工作区根>/cloudbase/migrations`；如需其他目录可在 cloudbaserc 的 `database.migrations` 覆盖。
- `cbf` 的工程根探测已按真机结论修正：仅当 `cwd/cloudbase` 存在工程特征（`.env` 或 `cloudfunctions/`）时才把 `cloudbase/` 视为旧布局嵌套工程根；仅存在 `cloudbase/migrations` 数据目录时工程根仍为 `cwd`。
- 迁移文件命名：`<14位UTC时间戳>_<name>.sql`，例如 `20261217103000_init_schema.sql`；`name` 仅小写字母与下划线且以字母开头（与 tcb CLI 的 `MIGRATION_NAME_PATTERN` 约束兼容，不含数字）。
- 本地校验：`cbf pg check [--dir <path>]`（CI 门禁，问题退出码 4）与 `cbf pg list [--dir <path>]`（清单）；校验文件名规范、UTC 时间戳合法性、版本唯一与 SQL 非空，隐藏文件与子目录忽略。
- 云函数内访问 CloudBase PG 的官方路径为 `app.rdb()`（PostgREST，内网网关 `/v1/rdb/rest`，`from(table)` / `rpc(fn, params)`）；个人版 PG 环境不提供 TCP 直连（云函数无 `PG_DSN`/`DATABASE_URL`）。`sdk/pg` 的 `PgSdk` 直连仅适用于具备 TCP 连接串的环境；框架 KV 持久化 Store 的云函数可用实现见 `createPgRestKvStore` / `createCloudBasePgRestRpc`（见 `sdk/README.md`）。
- 框架 KV 表与 RPC 函数的建表迁移 SQL 位于 `scripts/pg/migrations/`，可复制到消费端 `cloudbase/migrations/` 后经 `applyMigration` 应用。
- 官方 `app.rdb().rpc()` 会把 `false`/`0`/`null` 等 falsy 标量响应归一为 `{}`，与真实空对象无法区分；因此 `20261217130000_cloudbaseone_kv_rpc.sql` 创建 RPC 后，由 `20261217140000_cloudbaseone_kv_rpc_wrap.sql` 将非 void 函数改为返回 jsonb 包装对象（`data`/`inserted`/`replaced`/`count`，`set`/`inc` 保持 void）。`createPgRestKvStore` 与 `createCloudBasePgRestRpc` 已按包装字段解包。

## 11. 数据库定时调用云函数（pg_cron + tencentdb_scf）

云函数 V2（`Functions.Backend=cbf`）不支持定时触发器；在 CloudBase PostgreSQL 环境中，官方提供 `tencentdb_scf` 扩展（配合 `pg_cron`）从数据库定时向云函数网关发起 POST 请求。真机核对（个人版 PG 环境 `ap-shanghai`）：

- `tencentdb_scf` 1.1 同步/异步调用云函数 V2 的 `POST /v1/functions/<函数名>` 均可用，异步队列由 Background Worker 消费（5 秒内完成并写入 `tencentdb_scf._http_response`）；
- `pg_cron` 1.6 与 `pgcrypto` 1.3 可直接通过 `CREATE EXTENSION` 安装，无需修改实例参数；`* * * * *`（每分钟）与 `5 seconds`（间隔语法）任务均能正常执行并记录到 `cron.job_run_details`；端到端验证中 `cron.schedule` → `tencentdb_scf_post(sync := false)` → `/v1/functions/<函数名>` 每 5 秒触发一次，云函数收到 `Type=Timer`、`TriggerName` 字段并返回 HTTP 200；
- **调度表达式注意**：pg_cron 支持 5 字段标准 cron（`分 时 日 月 周`）或间隔语法（`N seconds/minutes/hours/days`）；实测 6 字段表达式（如 `*/5 * * * * *`）虽然 `cron.schedule` 创建成功，但任务不会触发，不要使用。

**启用扩展**（建议写入迁移 SQL，幂等）：

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS tencentdb_scf;
```

**配置环境与凭据**（运维命令执行一次，API Key 不写入迁移 SQL/代码库）：

```sql
SELECT tencentdb_scf.set_cloudbase_env_id('<CLOUDBASE_ENV_ID>');
SELECT tencentdb_scf.set_cloudbase_api_key('<CLOUDBASE_APIKEY>');
```

API Key 经 `pgcrypto` 加密后保存于 `tencentdb_scf.config`；`tencentdb_scf_post` 的 `path` 必须以 `/v1/functions/` 开头，完整 URL 由扩展拼接为 `https://<env_id>.api.tcloudbasegateway.com<path>`，敏感请求头（`Authorization`/`Host`/`Cookie` 等）会被自动过滤。

**定义调度函数与定时任务**（示例：每分钟调用 `jobs` 云函数，body 构造与运行时 `normalizeTimerEvent` 对齐的 Timer 事件）：

```sql
CREATE OR REPLACE FUNCTION public.cb_dispatch_jobs() RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM tencentdb_scf.tencentdb_scf_post(
        path := '/v1/functions/jobs',
        headers := '{}'::jsonb,
        body := json_build_object(
            'Type', 'Timer',
            'TriggerName', 'jobs-every-minute',
            'Time', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
            'Message', ''
        )::text,
        sync := false,
        timeout_milliseconds := 120000
    );
END;
$$;

REVOKE ALL ON FUNCTION public.cb_dispatch_jobs() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cb_dispatch_jobs() TO service_role;

-- pg_cron 调度表达式：5 字段标准 cron（分 时 日 月 周）或间隔语法（如 '1 minute'、'5 seconds'）
SELECT cron.schedule('jobs-every-minute', '* * * * *', 'SELECT public.cb_dispatch_jobs()');
```

- `sync := false` 走异步队列，适合定时任务；需要即时结果时用 `sync := true` 并设置 `timeout_milliseconds`（可配 `tencentdb_scf_result(req_id)` 查询响应）。
- 任务函数可继续使用运行时 `normalizeTimerEvent`（要求 `Type=Timer`、非空 `TriggerName`、带时区的 ISO `Time`）与 `scheduler.ts`（时间窗口、任务锁、幂等与失败隔离）；`pg_cron` 可能重复触发，必须保留任务锁与幂等键。
- 管理：`SELECT cron.unschedule('jobs-every-minute')`、查看 `cron.job` / `cron.job_run_details`、`tencentdb_scf.request_queue` / `tencentdb_scf._http_response`。
- 备选（不依赖 PG 扩展）：由云开发工作流定时触发（最小 15 分钟）或外部定时器调用同一云函数 HTTP API `/v1/functions/<函数名>`。
