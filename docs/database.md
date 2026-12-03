# 数据库访问（文档数据库 pgdoc）

CloudBase PostgreSQL 环境里的「文档数据库」：API 与 NoSQL 文档库完全一致（`app.database()` / `db.collection()`），
底层由 PostgreSQL 承载——集合登记在 `pgdoc_catalog.collections`，数据落在 `pgdoc_data.documents_<collection_id>` 分片。
因此**不要**为业务数据另建 SQL 表，也不要混用 PostgREST。

[`../sdk/modules/database/`](../sdk/modules/database/) 的 `DatabaseService` 就是这层 API 的封装：它只做参数校验、
结果收窄与重试策略，链式调用原样转给 SDK，不改变官方语义。集合清单、索引与 TTL 见
[`deployment.md`](./deployment.md) 的「集合与索引」。

> 需要 SQL 语义（运维脚本、批量修复、跨表分析）时改用 [`PostgreSQL.md`](./PostgreSQL.md) 的独立 PG SDK，
> 它不进主 barrel，也不会被 Web 侧产物引入；注意该 SDK 目前未接入业务代码，属预留给运维场景的能力。

## 1. 初始化

浏览器 / Webview：

```javascript
import cloudbase from "@cloudbase/js-sdk";

const app = cloudbase.init({ env: "your-env-id" });
const db = app.database();
const _ = db.command;
```

Node 云函数（本项目 `cloudfunctions/wechat/lib/repository.ts` 的用法）：

```ts
import { CloudBaseApp, DatabaseService } from "../../sdk";

// 凭据由 lib/config.ts 注入；accessKey = service_role 的 API Key
const app = CloudBaseApp.getInstance({ env, accessKey });
const db = new DatabaseService(app);
```

三条约束：

- **单例复用**：一个进程只 `init` 一次并缓存 `db`，不要每次请求重建。
- **显式传 env**：长驻进程无法从事件推断环境。
- **服务端身份靠 accessKey**：平台不向云函数注入临时凭据。

## 2. CRUD 标准写法

| 操作 | 写法 | 返回 |
|---|---|---|
| 新增（自增 ID） | `db.collection(c).add(data)` | `{ _id }` |
| 新增（指定 ID） | `db.collection(c).doc(id).set(data)` | `{ updated, created }` |
| 按 ID 读 | `db.collection(c).doc(id).get()` | `{ data: [] }`（不存在为空数组，不抛错） |
| 条件读 | `db.collection(c).where(cond).get()` | `{ data: [] }` |
| 按 ID 局部更新 | `db.collection(c).doc(id).update(data)` | `{ updated }` |
| 条件更新 | `db.collection(c).where(cond).update(data)` | `{ updated }`（**CAS 判据**） |
| 按 ID 删除 | `db.collection(c).doc(id).remove()` | `{ deleted }` |
| 条件删除 | `db.collection(c).where(cond).remove()` | `{ deleted }` |
| 计数 | `db.collection(c).where(cond).count()` | `{ total }` |

`set` 与 `update` 的区别：`set` **整体覆盖**（未提供的字段会被删除），`update` 只改提供的字段。
需要「不存在则创建、存在则整体替换」用 `set`；需要局部改字段用 `update`。

## 3. 操作符（`db.command`）

| 操作符 | 用途 | 示例 |
|---|---|---|
| `_.inc(n)` | 原子自增 | `update({ count: _.inc(1) })` |
| `_.mul(n)` | 原子乘 | `update({ price: _.mul(1.1) })` |
| `_.push(items)` | 数组追加 | `update({ tags: _.push(['new']) })` |
| `_.pull(item)` | 数组移除 | `update({ tags: _.pull('old') })` |
| `_.set(value)` | 显式赋值 | `update({ status: _.set('active') })` |
| `_.remove()` | 删除字段 | `update({ tmp: _.remove() })` |
| `_.eq / _.neq / _.lt / _.lte / _.gt / _.gte` | 条件比较 | `where({ lastSeenAt: _.lt(cursor) })` |

`DatabaseService` 另外提供 `compare(operator, value)` 与 `fieldUpdate(operator, value)`，避免业务层直接反射
`command` 工厂：`service.compare('lt', cursor)`、`service.fieldUpdate('inc', 1)`。

## 4. 排序与分页

```javascript
const page = await db.collection("cb_sessions")
  .where({ clientId, status: "active" })
  .orderBy("lastSeenAt", "asc")
  .skip(20)
  .limit(10)
  .get();
```

`skip + limit` 是偏移分页；游标分页用 `where({ 排序字段: _.lt(cursor) }) + limit`，避免深偏移。

## 5. 易错点

1. **`add()` 的返回值是 `result._id`**，不是 `result.id`、`result.data.id` 或 `result.insertedId`。
2. **不要手写 `_openid`**：它由 SDK 按当前登录身份自动写入，手写会报错。
3. **嵌套字段更新要用点号**：`update({ 'user.name': 'x' })`；直接传对象会把整个子文档替换掉。
4. **写操作不要只看 Promise resolve**：必须检查 `updated` / `deleted` 是否大于 0，权限规则拒绝时也可能是「正常返回」。
5. **安全规则缓存 2–5 分钟**：改完规则立刻写可能仍被拒，别急着判定规则写错。
6. **`.doc(id).update()` 与 owner 规则**：依赖 `doc.authorId == auth.uid` 这类规则时，`.doc(id)` 写常被拒；
   改走 `where({ _id: id, authorId })` 更稳。

## 6. 本项目约定（实测，非官方文档能力）

以下三点在本项目里是**刻意为之**，改动前请先读原因：

| 约定 | 写法 | 原因 |
|---|---|---|
| 自定义主键用 `add` | `add({ ...data, _id: id })` | 官方推荐 `.doc(id).set()`，但 `set` 无法区分「新建」与「已存在」；nonce、幂等占位依赖「主键冲突」判断重放，必须能拿到冲突失败 |
| 更新包一层 `$set` | `doc(id).update({ $set: patch })` | pgdoc 下把当前为 `null` 的字段改成对象时，直接 `update` 会失败；显式 `$set` 可绕过。属于平台兼容层限制 |
| 不放 `_id` 进 `set` 载荷 | `doc(id).set(data)` | pgdoc 下 `set` 载荷再带 `_id` 会报 `INVALID_PARAM`（不能更新 `_id`） |

`DatabaseService` 已把「读结果取 `data`、更新取 `updated`、删除取 `deleted`」统一收窄，
并在发出请求前校验写入载荷（`_openid` 一律拒绝，`set/update` 拒绝 `_id`），业务层直接用返回值判断即可。

## 7. 参考

- 官方文档库指南：CloudBase 文档站 → 数据库 → 文档数据库（Web SDK）
- 官方 CRUD 说明：创建用 `add` / 指定 ID 用 `.doc(id).set()`；`add` 的 ID 在 `result._id`
- 安全规则：集合级 `CUSTOM` / `READONLY` 等，改动后需数分钟生效
