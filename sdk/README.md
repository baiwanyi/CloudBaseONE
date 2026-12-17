# CloudBase SDK

`@cloudbase/js-sdk` v3 的薄封装。官方已覆盖的能力（认证、存储、云函数、AI、数据模型、云托管）直接使用官方 API；本包只提供官方缺失的能力：实例管理、文档数据库安全门面、通用工具、薄适配函数，以及 Node 专用 PostgreSQL 直连。

## 入口

| 入口 | 导出路径 | 运行环境 | 内容 |
|---|---|---|---|
| 主入口 | `cloudbaseone/sdk` | 浏览器 / Node | 内核、数据库门面、薄适配函数、官方类型转出 |
| PG 入口 | `cloudbaseone/sdk/pg` | 仅 Node | PostgreSQL 直连、连接池、SQL 构造、错误体系 |

PG 能力刻意不进主入口，避免浏览器产物拉入 `pg` 驱动。

---

## 1. 应用实例（CloudBaseApp）

```ts
import { CloudBaseApp } from 'cloudbaseone/sdk'

const app = CloudBaseApp.getInstance({
    env: 'your-env-id',
    accessKey: 'publishable-key',      // 浏览器端
})
```

### API

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `CloudBaseApp.getInstance(config)` | `config: CloudBaseConfig` | `CloudBaseApp` | 按配置指纹获取或创建实例（LRU 上限 10）。`env` 必填；`config.env` 为空时抛 `Error` |
| `CloudBaseApp.getMostRecentInstance()` | 无 | `CloudBaseApp \| null` | 取最近访问/创建的实例 |
| `CloudBaseApp.clearAll()` | 无 | `Promise<void>` | 销毁全部实例并清空内存凭证 |
| `app.getAuth()` | 无 | `SdkAuth` | 同步取 Auth 实例；**禁止 `await`**（官方 auth 是 then 拦截 Proxy） |
| `app.getDatabase()` | 无 | `SdkDatabase` | 取底层 database 实例，供扩展能力使用 |
| `app.getStorage()` | 无 | `SdkApp['storage']` | 取底层 storage 实例 |
| `app.getRawAppSync()` | 无 | `SdkApp \| null` | 同步取底层 app，未初始化返回 `null` |
| `app.parseContext(context)` | `context: Record<string, unknown>` | `ParseContextResult` | 解析云函数上下文，失败或未初始化返回 `{}` |
| `app.getConfig()` | 无 | `Omit<CloudBaseConfig, 'secretId' \| 'secretKey' \| 'sessionToken' \| 'credentials' \| 'accessKey' \| 'context'>` | 取脱敏配置快照；`auth` 为浅拷贝，修改不影响内部状态 |
| `app.destroy()` | 无 | `Promise<void>` | 登出并移出缓存；登出失败不影响销毁 |
| `app.raw` | — | `SdkApp` | 底层 app 实例，未初始化时抛错 |

### `CloudBaseConfig`

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `env` | `string` | 必填 | 环境 ID |
| `accessKey` | `string` | — | Publishable Key，浏览器免密访问 |
| `secretId` / `secretKey` | `string` | — | 服务端密钥 |
| `sessionToken` | `string` | — | STS 临时凭证令牌 |
| `region` | `string` | 官方默认 | 地域 |
| `endPointMode` | `'GATEWAY' \| 'CLOUD_API'` | `'GATEWAY'` | 接入模式 |
| `timeout` | `number` | 官方默认 | 请求超时（毫秒） |
| `lang` | `'zh-CN' \| 'en-US'` | — | 错误信息语言 |
| `auth.detectSessionInUrl` | `boolean` | `false` | 从 URL 探测会话 |
| `auth.persistence` | `'local' \| 'session' \| 'none'` | `'none'` | 会话持久化 |
| `credentials` | `{ privateKey, privateKeyId, envId }` | — | 自定义登录私钥，映射为官方 snake_case |
| `context` | `Record<string, unknown>` | — | 云函数免签上下文；**不入配置快照** |

凭证仅存内存、按环境 ID 隔离，不写 localStorage。相同配置复用实例，指纹覆盖全部配置字段。

---

## 2. 文档数据库（DatabaseService）

```ts
import { DatabaseService } from 'cloudbaseone/sdk'

const db = new DatabaseService(app)
await db.createCollection('notes')

const items = await db.collection('notes')
    .where({ status: 'active' })
    .orderBy('createdAt', 'desc')
    .limit(20)
    .get()

await db.collection('notes').add({ title: 'hello' })
await db.collection('notes').doc('id').update({ status: 'done' })
```

### 服务门面

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `new DatabaseService(app)` | `app: CloudBaseApp` | `DatabaseService` | 创建门面 |
| `db.collection(name)` | `name: string` | `CollectionHandle` | 取集合引用；校验集合名 |
| `db.createCollection(name)` | `name: string` | `Promise<void>` | 创建集合；不支持时抛 `DB_CREATE_COLLECTION_UNAVAILABLE` |
| `db.command()` | 无 | `Chain` | 取官方 command 操作符工厂 |
| `db.compare(op, value)` | `op: QueryOperator`, `value: unknown` | `unknown` | 生成比较操作符（`eq/neq/lt/lte/gt/gte`） |
| `db.fieldUpdate(op, value?)` | `op: UpdateOperator`, `value?: unknown` | `unknown` | 生成更新操作符（`inc/mul/push/pull/remove/set`） |
| `db.regexp(pattern, options?)` | `pattern: string`, `options?: string` | `unknown` | 生成正则操作符；pattern 限 1–512 字符 |
| `db.serverDate(offset?)` | `offset?: number` | `unknown` | 生成服务端时间操作符 |
| `db.runTransaction(handler, options?)` | `handler: (tx: TransactionScope) => Promise<T>`, `options?: { times?: number }` | `Promise<T>` | 事务执行；默认重试 3 次；`times` 必须为非负整数 |
| `db.raw` | — | `Chain` | 底层 database 实例（惰性缓存） |

### 集合句柄（CollectionHandle）

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `col.doc(id)` | `id: string` | `DocumentHandle` | 取文档引用；校验 ID |
| `col.add(data)` | `data: Record<string, unknown>` | `Promise<AddResult>` (`{ id?: string }`) | 新增单条；允许携带 `_id`，禁止 `_openid` |
| `col.addAll(docs)` | `docs: Array<Record<string, unknown>>` | `Promise<AddResult>` (`{ ids: string[] }`) | 批量新增，每批 20 条并发；**非原子**，部分失败抛 `DB_ADD_ALL_PARTIAL` 并给出已成功条数 |
| `col.where(condition?)` | `condition?: QueryCondition` | `QueryBuilder` | 创建查询，默认空条件 |
| `col.get()` | 无 | `Promise<GetResult>` (`{ data: T[] }`) | 查询集合（默认 limit 20） |
| `col.count()` | 无 | `Promise<CountResult>` (`{ total: number }`) | 统计文档数 |
| `col.aggregate()` | 无 | `AggregatePipeline` | 创建聚合管道 |
| `col.raw` | — | `Chain` | 底层集合对象 |

### 查询构建器（QueryBuilder）

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `q.where(condition)` | `condition: QueryCondition` | `QueryBuilder` | 追加过滤条件；递归校验危险操作符与键数预算 |
| `q.orderBy(field, direction?)` | `field: string`, `direction?: 'asc' \| 'desc'` | `QueryBuilder` | 排序字段，最长 64 字符 |
| `q.limit(value)` | `value: number` | `QueryBuilder` | 限制条数，钳制到 0–1000 并取整 |
| `q.skip(value)` | `value: number` | `QueryBuilder` | 跳过条数，钳制到 0–10000 并取整 |
| `q.field(fields)` | `fields: Record<string, boolean \| 0 \| 1>` | `QueryBuilder` | 字段投影 |
| `q.get()` | 无 | `Promise<GetResult>` | 执行查询（可重试） |
| `q.count()` | 无 | `Promise<CountResult>` | 统计匹配数（可重试） |
| `q.update(data)` | `data: Record<string, unknown>` | `Promise<UpdateResult>` (`{ updated: number }`) | 条件更新；**不重试** |
| `q.remove()` | 无 | `Promise<RemoveResult>` (`{ deleted: number }`) | 条件删除；**不重试** |
| `q.watch(options)` | `options: RealtimeWatchOptions<T>` | `RealtimeListener` | 实时监听，`close()` 幂等 |
| `q.aggregate()` | 无 | `AggregatePipeline` | 创建聚合管道 |

### 文档句柄（DocumentHandle）

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `doc.field(projection)` | `projection: Record<string, boolean \| 0 \| 1>` | `DocumentHandle` | 指定返回字段 |
| `doc.get()` | 无 | `Promise<GetResult>` | 读取文档，不存在返回空数组 |
| `doc.set(data)` | `data: Record<string, unknown>` | `Promise<SetResult>` (`{ updated?, created? }`) | 覆盖写入（不存在则创建） |
| `doc.update(data)` | `data: Record<string, unknown>` | `Promise<UpdateResult>` | 局部更新 |
| `doc.remove()` | 无 | `Promise<RemoveResult>` | 删除文档 |
| `doc.watch(options)` | `options: RealtimeWatchOptions<T>` | `RealtimeListener` | 实时监听单文档 |

写入载荷统一禁止 `_openid`，更新/覆盖禁止 `_id`（`add` 除外）。

### 聚合管道（AggregatePipeline）

`match` / `group` / `sort` / `project` / `limit` / `skip` / `lookup` / `unwind` / `addFields` / `count` 均返回 `AggregatePipeline` 以支持链式调用；聚合阶段只做结构预算校验（深度 ≤ 10、单层键 ≤ 100、整树键 ≤ 500、数组长度 ≤ 1000），不套用查询操作符黑名单。

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `pipe.end<T>()` | 无 | `Promise<AggregateResult<T>>` (`{ data: T[], requestId?: string }`) | 执行聚合管道（可重试） |
| `pipe.raw` | — | `Chain` | 底层聚合对象 |

### 事务上下文（TransactionScope）

仅在 `runTransaction` 回调内有效，回调结束后自动失效；回调外调用 `collection()` 抛 `DB_TRANSACTION_INVALID`。

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `tx.collection(name)` | `name: string` | `CollectionHandle` | 取事务内集合引用 |

### 校验工具

从 `cloudbaseone/sdk` 直接导入：`validateCollectionName(name)`、`validateDocId(id)`、`validateFilter(filter)`、`validateAggregateStructure(value)`、`validateWriteData(data, { allowId? })`、`validateProjection(projection)`、`validateOrderBy(field)`、`sanitizeLimit(limit)`、`sanitizeSkip(skip)`。全部为纯函数，校验失败抛 `CloudBaseSdkError`。

---

## 3. 内核工具（core）

### 微信小程序调用上下文

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `getWechatMiniContext(context?)` | `context?: unknown`（云函数入口第二个参数） | `WechatMiniContext`（`openId` / `appId` / `unionId`） | 调用官方 `getCloudbaseContext` 合并 `process.env` 与 `context.environment/environ`，只读取 `WX_OPENID` / `WX_APPID` / `WX_UNIONID`；缺失或非字符串字段为空串 |

仅 `wx.cloud.callFunction` 等注入 `WX_*` 上下文的调用有效；不读取密钥类变量、不写日志。业务在 `createScope(seed, runtimeContext)` 中调用它把身份写入作用域：

```ts
import { getWechatMiniContext } from 'cloudbaseone/sdk'

createScope: (seed, runtimeContext) => ({
    ...createBaseScope(seed),
    ...getWechatMiniContext(runtimeContext),
})
```

### 错误与重试

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `CloudBaseSdkError.from(error, options?)` | `error: unknown`, `options?: { isProduction?: boolean }` | `CloudBaseSdkError` | 把任意错误归一；`code`/`category`/`message` 稳定 |
| `error.toJSON()` | 无 | `CloudBaseErrorResponse` | 生产环境泛化 `message` 并剔除堆栈与明细 |
| `CloudBaseSdkError.is(error)` | `error: unknown` | `boolean` | 类型守卫 |
| `getSafeErrorMessage(error, isProduction)` | `error: unknown`, `isProduction: boolean` | `string` | 取对外安全文案；生产固定为「服务器内部错误」 |
| `isNotFoundErrorCode(error)` | `error: unknown` | `boolean` | 判断是否资源不存在 |
| `isRetryable(error)` | `error: unknown` | `boolean` | 判断是否 network/system 类或瞬时连接错误 |
| `withRetry(fn, options?)` | `fn: () => Promise<T>`, `options?: RetryOptions` | `Promise<T>` | 指数退避重试；默认重试 3 次（共 4 次尝试） |

`RetryOptions`：`maxRetries`（默认 3）、`initialDelayMs`（200）、`maxDelayMs`（10000）、`shouldRetry`、`totalTimeoutMs`、`signal`。官方请求层已有 `retryOptions`，避免与官方重试叠加。

### URL 与脱敏

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `validateUrl(url)` | `url: string` | `void` | 仅允许公网 http/https 的 80/443 端口；拒绝内网 IP（含 IPv6 CIDR、NAT64）、userinfo 与尾部点域名。**仅做字符串层初筛，真实请求路径须复核解析后的 IP** |
| `sanitizeHeaders(headers)` | `Record<string, string \| string[] \| undefined>` | 同类型 | 敏感头掩码；保持数组形状 |
| `sanitizeSecret(secret)` | `secret: string` | `string` | ≤16 位返回 `****`；更长保留前后各 4 位 |
| `isProductionEnv()` | 无 | `boolean` | 安全读取 NODE_ENV；浏览器无 process 时返回 false |

### 类型守卫

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `isRecord(value)` | `unknown` | `value is Record<string, unknown>` | 排除数组与 Date/Map/Set/Promise |
| `isFunction(value)` | `unknown` | `value is (...args: unknown[]) => unknown` | 函数判定 |
| `toRecord(value)` | `unknown` | `Record<string, unknown>` | 失败返回 `{}` |
| `readString(value, key, fallback?)` | `unknown`, `string`, `string` | `string \| undefined` | 安全读取字符串 |
| `readNumber(value, key, fallback?)` | `unknown`, `string`, `number` | `number \| undefined` | 安全读取有限数值 |
| `readDataArray(value)` | `unknown` | `Array<Record<string, unknown>>` | 从 `data` 字段取记录数组，逐项过滤 |
| `readRecordArray(value)` | `unknown` | `Array<Record<string, unknown>>` | 仅从对象的 `data` 字段取数组 |

### 底层调用与响应

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `invokeMethod(target, method, args, options?)` | `Record<string, unknown>`, `string`, `readonly unknown[]`, `InvokeOptions?` | `unknown` | 显式绑定 `this` 调用底层方法；方法缺失抛带码错误 |
| `invokeWithRetry(target, method, args, options?)` | 同上 | `Promise<T>` | 带重试的动态调用 |
| `unwrapResponse(response, category, unwrapData?)` | `unknown`, `ErrorCategory`, `boolean` | `T` | 解包未知形态响应的 `error` 字段 |
| `unwrapData(response, category?)` | `unknown`, `ErrorCategory?` | `T` | 先判 `error` 再取 `data`；缺 `data` 抛 `INVALID_RESPONSE` |
| `toPaginatedList(result, numericKeys?)` | `unknown`, `readonly string[]` | `T` | 归一分页列表，逐项过滤非记录元素 |
| `buildInitOptions(config, storage)` | `CloudBaseConfig`, `MemoryStorage` | `Record<string, unknown>` | 把公开配置映射为官方 init 入参 |

---

## 4. 云存储服务（StorageService）

对上传、显示、删除的完整流程封装，内置 base64 头部与魔数校验、图片样式编译、权限判定与结果归一。

```ts
import { StorageService } from 'cloudbaseone/sdk'

const storage = new StorageService(app, {
    pathPrefix: 'uploads',
    allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
    maxFileSize: 5 * 1024 * 1024,
    requireAuth: true,
})

// 上传：支持 base64 data URL、Uint8Array、Blob 或文本
const uploaded = await storage.upload(
    { base64: 'data:image/png;base64,iVBORw0...' },
    { cloudPath: 'uploads/avatar.png' },
)

// 显示：取临时链接并附加图片样式
const url = await storage.display(uploaded.fileID, {
    style: {
        resize: { mode: 'width', value: 400 },
        crop: { width: 400, height: 400, gravity: 'center' },
        format: 'webp',
        quality: 80,
        watermark: { text: 'CloudBase', gravity: 'southeast' },
    },
    expiresIn: 600,
})

// 删除：逐项归一结果，部分失败抛 STORAGE_REMOVE_PARTIAL
await storage.remove([uploaded.fileID])
```

### 服务 API

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `new StorageService(app, config?)` | `app: CloudBaseApp`, `config?: StorageServiceConfig` | `StorageService` | 创建服务；默认 `pathPrefix='uploads'`、上限 10 MiB、`requireAuth=true` |
| `storage.upload(body, options?)` | `body: StorageUploadBody`, `options?: StorageUploadOptions` | `Promise<StorageUploadResult>` (`{ fileID, cloudPath, size, mimeType }`) | 校验后上传；base64 输入自动解析并解码 |
| `storage.display(fileID, options?)` | `fileID: string`, `options?: StorageDisplayOptions` | `Promise<string>` | 取临时链接并附加样式；有效期默认 300 秒、上限 900 秒 |
| `storage.displayBatch(fileIDs, options?)` | `readonly string[]`, `StorageDisplayOptions?` | `Promise<string[]>` | 批量显示 |
| `storage.remove(fileIDs, options?)` | `readonly string[]`, `StorageRemoveOptions?` | `Promise<StorageRemoveResult>` | 删除并逐项归一结果 |

### base64 校验

`parseBase64Image(input, options?)` 解析 `data:<mime>;base64,<payload>`，依次校验：头部格式、`;base64` 标记、MIME 白名单、base64 字符合法性、大小上限、文件魔数与声明 MIME 一致性。失败抛 `STORAGE_BASE64_INVALID` / `STORAGE_MIME_NOT_ALLOWED` / `STORAGE_MIME_MISMATCH` / `STORAGE_FILE_TOO_LARGE`。

`detectImageMime(bytes)` 按魔数识别 PNG/JPEG/GIF/WebP/BMP；`isBase64ImageInput(value)` 判断是否为 `{ base64: string }` 输入。

### 图片样式（ImageStyle）

`buildImageStyle(style)` 编译为官方图片处理参数：缩放/裁剪/圆角/旋转/格式/质量/模糊/锐化归入 `imageMogr2/...`，文字水印（`watermark/2/...`）与极智压缩（`imageSlim`）作为独立操作用 `|` 并列（符合官方参数规范）；`applyImageStyle(url, style)` 附加到访问 URL。所有数值和枚举均在编译期校验，杜绝样式字符串注入；水印文字按官方要求做 URL 安全 Base64 编码。

`styleName`（控制台预置样式）与其它样式字段互斥，同时传入会抛 `STORAGE_STYLE_INVALID`；访问链接已含 `imageMogr2`/`imageView2`/`watermark/2`/`imageSlim` 时追加样式会抛 `STORAGE_STYLE_CONFLICT`。

| 字段 | 类型 | 说明 |
|---|---|---|
| `resize` | `{ mode, value }` | `percent` 取 1–1000；`width`/`height` 取 1–10000 像素；`fit`/`fill` 取 `[宽, 高]` |
| `crop` | `{ width, height, gravity? }` | 缩放裁剪，锚点支持九宫格 |
| `cut` | `{ width, height, dx, dy }` | 自定义裁剪 |
| `radius` / `rotate` | `number` | 圆角半径 / 旋转角度 0–360 |
| `format` | `ImageFormat` | `jpg/png/webp/gif/heif/avif/tpg/astc/src` |
| `quality` | `number` | 相对质量 0–100 |
| `blur` / `sharpen` | `{ radius, sigma }` / `number` | 高斯模糊 / 锐化 10–300 |
| `watermark` | `ImageWatermark` | 文字水印，支持字号、颜色、透明度、锚点与偏移 |
| `slim` | `boolean` | 极智压缩（需在控制台开通） |
| `styleName` | `string` | 控制台预置样式名，使用 `imageView2/style/<name>` |

图片处理默认开启且实时处理，不修改原图；极智压缩与高级压缩需在控制台开通。

### Bucket 存储服务（BucketStorageService）

基于官方 `app.storage.from(bucket)` 的 Neo 环境对象接口，面向服务端文件管理（不替换传统 `StorageService`）。构造：`new BucketStorageService(app, { bucket, minSignedUrlSeconds?, maxSignedUrlSeconds? })`，`app` 传入 `CloudBaseApp` 实例；签名有效期默认范围 300–900 秒（5–15 分钟）。

| 方法 | 入参 | 返回 | 说明 |
|---|---|---|---|
| `createSignedUrl(path, { prefix, expiresIn?, download? })` | 对象路径、归属前缀、有效期秒数、下载选项 | `string`（fullSignedURL） | 有效期缺省取配置下限，超出范围抛 `STORAGE_INVALID_EXPIRY`；官方错误归一为 `STORAGE_SIGNED_URL_FAILED` |
| `createSignedUrls(paths, { prefix, expiresIn? })` | 路径数组 | `{ path, url, error }[]` | 任一越权整体拒绝且不发起官方调用；单项失败保留在条目中 |
| `exists(path, { prefix })` | 对象路径 | `boolean` | 官方错误归一为 `STORAGE_QUERY_FAILED` |
| `info(path, { prefix })` | 对象路径 | `BucketObjectInfo` | 只返回 `path / size / contentType / etag / lastModified / createdAt` 白名单字段 |
| `remove(paths, { prefix })` | 路径数组 | `string[]` | 全部路径先经归属校验；返回成功删除的对象路径；官方错误 `STORAGE_REMOVE_FAILED` |
| `listPaths(prefixPath, { maxObjects?, pageSize? })` | 目录前缀 | `{ paths, isTruncated }` | 游标分页（请求前缀带结尾 `/`、`withDelimiter: false`）；默认上限 1000、页 100；条目路径取自真机返回的 `name` 字段（完整 Bucket 内路径）；响应 name 缺失或越出前缀、游标缺失或不推进抛 `STORAGE_RESPONSE_INVALID` 或 `STORAGE_PATH_FORBIDDEN` |
| `cleanupOrphans({ prefix, isReferenced, maxObjects?, pageSize?, dryRun? })` | 扫描前缀、引用判定回调 | `{ scanned, orphans, deleted, isTruncated }` | 仅删除 `isReferenced` 返回 false 的对象；`dryRun` 不删除；回调抛错直接上抛且不执行删除 |

路径规范与归属校验由 `assertObjectPath`、`normalizePrefix`、`assertPathInPrefix` 导出：非空、无首尾斜杠、无空段/`.`/`..`/反斜杠/控制字符，拒绝编码后的分隔符或点段穿越；归属要求路径以「前缀/」开头，空前缀不允许，越权抛 `STORAGE_PATH_FORBIDDEN`。

权限最终由 `storage.objects` 的 RLS 策略与调用身份决定；真实 pgstore bucket 与 RLS 行为需在 PostgreSQL 环境实测确认（Gate 0.5）。

### 安全边界

- 前端权限判定（`requireAuth`）只提供即时反馈，**真正的访问控制必须由云存储安全规则或服务端兜底**；`authErrorCode` 只允许 `STORAGE_[A-Z0-9_]+` 格式。
- `fileID` 格式固定为 `cloud://<env>/<path>`，非法 ID 抛 `STORAGE_INVALID_FILE_ID`。
- 临时链接有效期钳制到 1–900 秒；`displayBatch` 单次官方调用批量取链接，避免 N+1 请求。
- base64 图片在解码前按 payload 长度估算大小并拒绝超限；同时校验 data URL 头、MIME 白名单与文件魔数（含 WebP 的 RIFF+WEBP 双标记），并支持带显式 `mimeType` 的裸 base64。
- 删除时顶层 `code` 直接抛出；官方结果缺失某文件判定为 `STORAGE_REMOVE_NO_RESULT`；部分失败抛 `STORAGE_REMOVE_PARTIAL` 并携带失败明细。

---

## 5. 薄适配函数（adapters）

官方 API 与框架口径不一致的部分，调用官方 API 前后按需使用。

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `adaptSession(session)` | `unknown` | `FrameworkSession` | 官方 `access_token`/`refresh_token`/`expires_in` 补出 camelCase 别名 |
| `toOfficialSession(session)` | `unknown` | `OfficialSession` | 反向转回 snake_case 供官方 `setSession` 使用 |
| `validateUploadPolicy(options, config?)` | `UploadOptions`, `StorageSecurityConfig?` | `void` | 上传前校验路径、大小、MIME 与扩展名白名单 |
| `validatePresignExpiry(expiry?, maxExpiry?)` | `number?`, `number?` | `number` | 钳制签名有效期到 1–900 秒，缺省 300 |
| `sanitizeFunctionOptions(options)` | `Record<string, unknown>` | `Record<string, unknown>` | 只保留官方字段（`name/data/type/method/path/header/parse/query/search`） |
| `validateConnectorMethod(method?)` | `string?` | `string` | 归一为小写并检查连接器方法白名单，缺省 `post` |

```ts
import {
    adaptSession, toOfficialSession,
    validateUploadPolicy, validatePresignExpiry,
    sanitizeFunctionOptions, validateConnectorMethod,
} from 'cloudbaseone/sdk'

const session = adaptSession(await app.getAuth().getSession())
await app.getAuth().setSession(toOfficialSession({ accessToken: 'at', refreshToken: 'rt' }))

validateUploadPolicy({ cloudPath: 'images/a.png', filePath: bytes, mimeType: 'image/png' }, {
    allowedMimeTypes: ['image/png'],
    allowedExtensions: ['.png'],
    maxFileSize: 1024 * 1024,
})
await app.uploadFile({ cloudPath: 'images/a.png', filePath: bytes })

await app.callFunction(sanitizeFunctionOptions({ name: 'echo', data: { a: 1 }, retry: true }))
const method = validateConnectorMethod('get')
await app.apis['myConnector'][method]({ params: { id: 1 } })
```

校验失败统一抛 `CloudBaseSdkError`。

`UploadOptions`：`cloudPath`（必填）、`filePath` / `fileBody`（二选一，同时传入抛 `STORAGE_INVALID_OPTIONS`）、`mimeType`、`size`、`headers`、`onUploadProgress`。本地路径对象 `{ filePath: string }` 必须显式提供 `size`。

`StorageSecurityConfig`：`allowedMimeTypes`、`allowedExtensions`、`maxFileSize`、`maxSignedExpiry`（供消费端传给官方签名接口，本包 `validatePresignExpiry` 的上限固定为 900 秒）。

---

## 6. PostgreSQL 直连（Node 专用）

```ts
import { PgSdk, sql, withPg } from 'cloudbaseone/sdk/pg'

const pg = PgSdk.create({
    host: 'db.example.com', port: 5432, user: 'app',
    password: process.env.DB_PASSWORD, database: 'app', ssl: true,
})
try {
    const rows = await pg.query<{ id: string }>(sql`select id from users where id = ${userId}`)
    await pg.transaction(async (tx) => {
        await tx.execute(sql`update users set active = ${true} where id = ${userId}`)
    })
} finally {
    await pg.close()
}

await withPg(config, async (client) => client.queryValue<number>(sql`select count(*) from users`))
```

### 客户端（PgSdk）

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `PgSdk.create(config)` | `config: PgConfig` | `PgSdk` | 创建实例；同配置共享连接池（引用计数） |
| `PgSdk.shutdownAll()` | 无 | `Promise<void>` | 关闭全部连接池，用于进程退出 |
| `pg.query<T>(input, params?)` | `string \| PgStatement`, `PgQueryParams?` | `Promise<PgQueryResult<T>>` | 执行查询 |
| `pg.queryOne<T>(input, params?)` | 同上 | `Promise<T \| null>` | 取首行 |
| `pg.queryValue<V>(input, params?)` | 同上 | `Promise<V \| null>` | 取首行首列标量 |
| `pg.execute(input, params?)` | 同上 | `Promise<PgMutationResult>` | 执行写语句 |
| `pg.transaction(handler, options?)` | `handler: (tx: PgTransactionContext) => Promise<T>`, `options?: PgTransactionOptions` | `Promise<T>` | 事务；支持隔离级别、只读、延迟与重试次数 |
| `pg.healthCheck()` | 无 | `Promise<PgHealthResult>` | 健康检查，失败不抛错 |
| `pg.close()` | 无 | `Promise<void>` | 释放连接租约；幂等 |
| `pg.settings` | — | `PgSettingsSnapshot` | 脱敏配置快照 |
| `pg.poolStats` | — | `PgPoolStats` | 连接池状态 |

`PgTransactionOptions`：`isolationLevel`（`read committed`/`repeatable read`/`serializable`）、`readOnly`、`deferrable`（仅支持 `serializable + readOnly`）、`retries`（0–5）。事务重试只保证数据库写入不重复；handler 内的 HTTP 调用、发信、文件写入等外部副作用必须自行幂等，或显式传 `retries: 0`。

### SQL 构造

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `sql(strings, ...values)` | 模板标签 | `SqlFragment` | 参数化 SQL；插值生成 `$n` 占位符 |
| `identifier(name)` | `name: string` | `SqlFragment` | 转义标识符；按点号分段加双引号，仅接受白名单字符 |
| `escapeIdentifier(name)` | `name: string` | `string` | 同上，返回字符串 |
| `join(fragments, separator?)` | `readonly SqlFragment[]`, `string?` | `SqlFragment` | 拼接片段并统一编号，默认 `', '` |
| `raw(text)` | `text: string` | `SqlFragment` | 原样内嵌 SQL，**仅限代码内固定文本** |
| `toPgStatement(input, params?)` | `string \| PgStatement`, `PgQueryParams?` | `PgStatement` | 归一化语句对象 |

`query`/`execute` 的字符串形态不做自动参数化，外部输入必须经模板插值传入。

### 配置与错误

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `resolvePgConfig(config)` | `PgConfig` | `ResolvedPgConfig` | 合并默认值并校验；生产环境强制 TLS |
| `toPoolConfig(config)` | `ResolvedPgConfig` | `PoolConfig` | 映射为 pg 驱动配置 |
| `buildPoolKey(config)` | `ResolvedPgConfig` | `string` | 生成连接池指纹（不含凭证原文） |
| `toSettingsSnapshot(config)` | `ResolvedPgConfig` | `PgSettingsSnapshot` | 脱敏配置快照 |
| `PG_DEFAULT_CONFIG` | — | 常量对象 | 默认端口、池大小、超时等 |
| `PgSdkError.from(error, options?)` | `unknown`, `{ isProduction? }` | `PgSdkError` | 错误归一；生产模式不携带 `cause` |
| `isRetryablePgError(error)` | `unknown` | `boolean` | 仅串行化冲突与死锁可重试 |
| `isUniqueViolation(error)` | `unknown` | `boolean` | 唯一约束冲突判定 |
| `getPgErrorMessage(code)` | `PgErrorCode` | `string` | 取错误码通用文案 |
| `PG_ERROR_CODES` | — | 常量对象 | 26 个稳定错误码 |
| `createConfigError(message)` | `string` | `PgSdkError` | 构造配置错误 |

### 结果映射

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `firstRow(rows)` | `readonly T[]` | `T \| null` | 取首行 |
| `firstValue(result)` | `PgQueryResult` | `V \| null` | 取首行首列标量 |
| `mapRows(rows, mapper)` | `readonly PgRow[]`, `PgRowMapper<T>` | `T[]` | 显式行映射 |
| `toPgQueryResult(result, durationMs)` | pg `QueryResult`, `number` | `PgQueryResult<T>` | 转换查询结果 |
| `toPgMutationResult(result, durationMs)` | pg `QueryResult`, `number` | `PgMutationResult` | 转换写结果 |
| `toPgField(field)` | pg `FieldDef` | `PgField` | 转换列元信息 |

查询结果中 `int8`/`numeric`/`decimal` 仍以字符串返回，避免大整数精度丢失。

### 持久化 Store（`pg/store`）

单表 `cloudbaseone_kv`（默认，可选 `table`）承载命名空间键值：`namespace + id` 复合主键、`data JSONB`、`expire_at BIGINT`（毫秒）、`updated_at BIGINT`。过期记录在读取与条件更新时视为不存在，`insert` 可接管过期记录，正确性不依赖清理任务。

| 接口 | 说明 |
|---|---|
| `buildPgKvSchemaSql(table?)` | 生成建表与过期部分索引 SQL，由迁移流程执行；Store 运行时不做 DDL |
| `createPgKvStore({ executor, table?, now? })` | 返回 `PgKvStore`：`get/set/insert/update/updateWhere/replaceWhere/updateWhereLt/updateWhereGt/inc/incWhereLessThan/decIfExists/remove/removeWhere/removeExpired`；`executor` 可传 `PgSdk` 或事务上下文 |
| `createPgIdempotencyStore(kv, namespace)` | 对齐中间件 `IdempotencyStore`（幂等占位、条件写回、重放） |
| `createPgCircuitStore(kv, namespace)` | 对齐中间件 `CircuitStore`（熔断状态与半开探测 CAS） |
| `createPgQuotaStore(kv, namespace)` | 对齐中间件 `QuotaStore`（条件自增判限、条件自减回滚） |
| `createPgLockoutStore(kv, namespace)` | 对齐设备鉴权 `LockoutStore`（失败窗口与锁定） |
| `createPgAccessTokenStore(kv, namespace)` | 对齐小程序域包 `AccessTokenStore`（令牌并发锁与写回） |
| `createPgTaskLockStore(kv, namespace)` | 对齐运行时 `TaskLockStore`（任务时间片认领与 owner 条件释放） |
| `createPgWindowLimiter(kv, { namespace, windowMs, limit, now? })` | 分布式固定窗口限流：`consume(key)` 返回是否在限额内 |

约束：表名经 `escapeIdentifier` 校验；字段名必须匹配 `^[A-Za-z_][A-Za-z0-9_]*$` 并作为参数传入 JSONB 函数；记录中的 `expireAt` 由适配器同步到 `expire_at` 列；`replaceWhere` 为条件合并写入（保留原记录字段，避免写回丢失 TTL）；条件更新与条件自增均在单条 SQL 内完成。

#### 云函数内 PostgREST RPC（`app.rdb().rpc()`）

云函数运行时（个人版等无 PG TCP 直连的环境）通过官方 `app.rdb().rpc()` 调用数据库函数完成原子 KV 操作，与 `PgKvStore` 同契约，可直接交给上述适配器：

| 接口 | 说明 |
|---|---|
| `createPgRestKvStore({ rpc })` | 注入 `PgRestRpcClient`（`rpc(fn, params) => Promise<{ data, error }>`）返回 `PgKvStore` |
| `createCloudBasePgRestRpc(app)` | 用 `CloudBaseApp` 的官方 `app.raw.rdb().rpc(fn, params)` 构造 RPC 端口 |
| `createCloudBasePgRestKvStore(app)` | 组合前两者，云函数内直接取得 `PgKvStore` |

RPC 函数（`cb_kv_get`/`set`/`insert`/`update`/`update_where`/`replace_where`/`update_where_lt`/`update_where_gt`/`inc`/`inc_where_less`/`dec_if_exists`/`remove`/`remove_where`/`remove_expired`）由迁移 SQL 创建（`scripts/pg/migrations/20261217130000_cloudbaseone_kv_rpc.sql` 与 `20261217140000_cloudbaseone_kv_rpc_wrap.sql`）：SECURITY DEFINER、固定 `search_path`、表启用 RLS，仅授予 `service_role` 执行权限。

官方 `app.rdb().rpc()` 会把 `false`/`0`/`null` 等 falsy 标量响应归一为 `{}`，无法与真实空对象区分；包装迁移将非 void 函数统一改为返回 jsonb 包装对象：`cb_kv_get` → `{"data": ...}`、`insert` → `{"inserted": bool}`、`replace_where` → `{"replaced": bool}`、计数函数 → `{"count": int}`；`set`/`inc` 保持 void（HTTP 204）。`createPgRestKvStore` 按包装字段解包，非预期形态抛 `PG_REST_RESPONSE_INVALID`。

---

## 7. 直接使用官方 API

以下能力官方 v3 已完整覆盖，本包不封装，从 `app` 直接调用：

```ts
// 认证：Result<T,E> 判别联合
const res = await app.getAuth().signInWithPassword({ email: 'a@b.com', password: '***' })
if (res.error === null) {
    // res.data.user / res.data.session
} else {
    // res.error 为 AuthError
}

// 存储 Bucket API
const { data, error } = await app.storage.from('images').upload('a.png', file)

// AI / 数据模型 / 云托管
const ai = app.ai
const orm = app.models
await app.callContainer({ name: 'web', method: 'POST', path: '/deploy', data: {} })
```

官方类型从主入口转出：

```ts
import type {
    Result, SafeResult, ICloudbaseError, CloudbaseErrorLike,
    ICloudbaseConfig, ICloudbase, CloudbaseClient,
    AuthCapability, DatabaseCapability, FunctionsCapability,
    StorageCapability, RealtimeCapability,
} from 'cloudbaseone/sdk'
```

---

## 8. 错误处理约定

- 本包能力失败统一抛 `CloudBaseSdkError`（主入口）或 `PgSdkError`（PG 入口），含 `code`、`category`、`message`。
- 官方 API 返回 `Result<T,E>` 时按官方契约判别 `error`，不要与本包错误形状混用。
- 生产模式下 `toJSON()` 泛化 `message` 并剔除堆栈与内部明细；`PgSdkError` 的 `cause` 亦不携带原始错误。
- `withRetry` 只对 network/system 类错误重试；写操作默认不重试，避免重复副作用。
