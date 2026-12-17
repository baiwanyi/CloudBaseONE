# 云函数运行时包（@cbf/runtime）

零第三方运行时依赖的源码包，提供 HTTP 事件归一、统一响应出口、守卫与管道编排、安全原语、实例缓存与分布式治理能力。构建时由 esbuild 内联进各云函数，部署包形态不变。

## 接入方式

按相对路径从汇总出口导入，不直接引用内部文件：

```ts
import { createHttpFunction, parseJsonObject } from '../../packages/runtime/src/middleware'
import { defineFunction } from '../../packages/runtime/src/core'
import { okEnvelope } from '../../packages/runtime/src/shared/envelope'
```

`shared/` 目录无汇总出口，需按文件导入。`http/server.ts` 不属于汇总出口，直连服务时单独导入。

运行时仅依赖 Node 内置 `node:crypto`、`node:http`、`node:net` 与 `Buffer`。全部配置由调用方注入，本包不读取 `process.env`，模块顶层无副作用。

---

## 一、入口与编排

### `createHttpFunction<TScope extends RequestScopeBase, TPayload>(options)`

创建符合「事件进、响应出」约定的云函数入口。固化编排为：生成 requestId → 创建作用域 → 事件归一 → OPTIONS 短路 → 守卫链 → 分发 → 异常归一 → 完成钩子 → 响应渲染。

| 参数 | 类型 | 必需 | 说明 |
|------|------|------|------|
| `createScope` | `(seed: ScopeSeed, runtimeContext?: unknown) => TScope` | 是 | 业务作用域工厂，接收 `{ requestId, startedAt }` 与云函数入口第二个参数（平台 context，Web 直连时为 `undefined`）；`clientIp` / `bodyBytes` / `bodyDigest` 由工厂回填；可用 `runtimeContext` 读取小程序身份等调用上下文 |
| `dispatch` | `(request, scope) => Promise<DispatchResult<TPayload>>` | 是 | 业务分发入口，返回状态码与业务载荷 |
| `normalizeError` | `(error, scope) => DispatchResult<TPayload>` | 是 | 异常归一，必须返回而不得再抛；解析、守卫、分发异常均经此映射 |
| `guards` | `readonly HttpGuard<TScope>[]` | 否 | 前置守卫，按声明顺序串行执行，抛错即中断；默认空 |
| `pathPrefix` | `string` | 否 | 挂载前缀，仅识别 `${prefix}/` 形式；默认不剥 |
| `securityHeaders` | `Readonly<Record<string, string>>` | 否 | 整套安全响应头覆盖；默认 `DEFAULT_SECURITY_HEADERS` |
| `corsOrigins` | `readonly string[] \| (() => readonly string[])` | 否 | 精确来源白名单，禁止 `*`；数组形态含非法值在构造期抛错。默认空数组即关闭 CORS |
| `createRequestId` | `() => string` | 否 | 请求 ID 生成器；默认 8 位十六进制 CSPRNG |
| `digestBody` | `(rawBody: string) => string` | 否 | 请求体摘要算法；默认不计算 |
| `maxBodyBytes` | `number` | 否 | 请求体字节上限，超限抛 413；默认 5.5 MiB |
| `resolveClientIp` | `(event: unknown) => string \| null` | 否 | 来源 IP 解析；默认探测 `requestContext` 网关字段 |
| `resolveResponseHeaders` | `(result, scope) => Readonly<Record<string, string>> \| undefined` | 否 | 按分发结果附加响应头（如 `Retry-After`） |
| `render` | `(input: RenderInput<TScope, TPayload>) => HttpResponse` | 否 | 响应渲染出口；缺省 JSON 包络，需要返回 XML/纯文本/二进制时注入 |
| `onCompleted` | `(input: CompletionInput) => void \| Promise<void>` | 否 | 完成钩子，入参含 `scope` / `result` / `method` / `path`；异常被吞掉 |
| `shouldAwaitCompletion` | `boolean` | 否 | 是否等待完成钩子结束；审计类函数应开启，默认不等待 |

**返回值**：`(event: unknown, runtimeContext?: unknown) => Promise<HttpResponse>`（第二个参数原样透传给 `createScope`，不写入日志）

**用途**：作为云函数 `main` 导出。OPTIONS 预检在守卫前短路返回 204，只回写 CORS 头。

### `defineFunction<TScope extends RequestScopeBase, TPayload>(options)`

声明式入口：在 `createHttpFunction` 基础上增加路由表与中间件管道。

| 参数 | 类型 | 必需 | 说明 |
|------|------|------|------|
| `routes` | `readonly RouteDefinition[]` | 是 | 路由声明，每条含 `method` / `path` / `handler` / 可选 `guards` |
| `middlewares` | `readonly PipelineMiddleware[]` | 否 | 洋葱模型中间件管道，按声明顺序环绕执行 |
| `onMiss` | `(ctx, miss) => DispatchResult \| Promise<DispatchResult>` | 是 | 路由未命中处理，404/405 文案与错误码由业务声明 |
| 其余选项 | — | — | 透传 `HttpFunctionOptions` 中除 `dispatch` 外的全部字段 |

**返回值**：`(event: unknown, runtimeContext?: unknown) => Promise<HttpResponse>`（第二个参数原样透传给 `createScope`）

**执行顺序**：全局守卫 → 管道 → 路由匹配 → 路由级守卫 → handler。管道在匹配前执行，未命中路由也会执行；路由参数仅对 handler 与路由级守卫可见。

### `runGuards<TScope>(guards, request, scope)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `guards` | `readonly HttpGuard<TScope>[]` | 守卫数组 |
| `request` | `CloudFunctionRequest` | 归一化请求 |
| `scope` | `TScope` | 业务作用域 |

**返回值**：`Promise<void>`。**用途**：串行执行守卫，任一抛错即中断。

### `runPipeline<TScope>(middlewares, ctx)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `middlewares` | `readonly PipelineMiddleware<TScope>[]` | 中间件数组 |
| `ctx` | `PipelineContext<TScope>` | 含 `request` 与 `scope` 的上下文 |

**返回值**：`Promise<void>`。**用途**：以 `next()` 组成洋葱模型。`next()` 重复调用或未调用均抛错，管道不吞异常。

### 定时事件与任务调度（`core`）

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `isTimerEvent(event)` | `unknown` | `boolean` | 判断是否为平台 `Type='Timer'` 事件 |
| `normalizeTimerEvent(event)` | `unknown` | `TimerEvent`（`triggerName/scheduledAt/scheduledTime/message`） | 归一 Timer 事件；非 Timer、缺字段、时间无时区一律抛 `TimerEventError` |
| `createScheduler({ tasks, lockStore, now? })` | `SchedulerOptions` | `Scheduler`（`handleTimer(event)`） | 按任务声明依次执行并返回 `SchedulerSummary` |
| `task.shouldRun(scheduledAt)` | `number` | `boolean` | 可选时间窗口判定；不命中记 `skipped(notDue)`，不占锁不执行 |
| `task.intervalMs` | 正数毫秒 | — | 派生时间片 `slot = floor(scheduledAt / intervalMs) * intervalMs` |
| `task.run(ctx)` | `TaskContext` | `void \| Promise<void>` | 任务主体；抛错隔离为 `failed`，错误消息脱敏截断 |
| `TaskLockStore` | `tryAcquire(id, owner, expiresAt)` / `release(id, owner)` | `Promise<boolean>` | 时间片认领存储；PG 侧用 `createPgTaskLockStore(kv, namespace)` |

同一任务同一时间片只能成功执行一次：认领键为 `任务名_时间片起点`，成功后记录保留至时间片结束（`expiresAt = max(slot + intervalMs, now + intervalMs)`），重复触发记 `skipped(locked)`；执行失败时条件释放认领以允许同片重试。任务名只允许字母、数字、下划线与连字符，重复声明在构造期抛错。单个任务失败（含认领存储异常，错误码 `LOCK_FAILED`）不影响后续任务；摘要 `ok` 为全部任务均未失败。任务本身仍需幂等——执行跨越时间片边界时可能被下一时间片的实例再次进入。

```ts
import { createScheduler, normalizeTimerEvent } from '../../packages/runtime/src/core'
```

---

## 二、请求处理

### `buildCloudFunctionRequest(event, options)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `event` | `unknown` | 平台原始事件 |
| `options` | `RequestBuildOptions` | 含 `pathPrefix` / `requestId` / `startedAt` / `digestBody` / `resolveClientIp` / `maxBodyBytes` |

**返回值**：`CloudFunctionRequest`。**用途**：归一为头键小写、路径剥前缀、请求体已解码计量的请求快照。

### `readRawBody(event, maxBodyBytes?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `event` | `HttpEvent` | 平台事件 |
| `maxBodyBytes` | `number \| undefined` | 可选体积上限 |

**返回值**：`{ rawBody: string; bodyBytes: number }`。**用途**：按 `isBase64Encoded` 解码请求体并按 UTF-8 计量字节数；超限抛 `HttpInputError(413)`。

### `normalizeHeaders(headers)` / `normalizeQuery(queryString)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `headers` / `queryString` | `Record<string, string \| undefined> \| undefined` | 原始字符串记录 |

**返回值**：`Record<string, string>`。**用途**：仅保留字符串值；头键转小写并过滤 `__proto__` / `constructor` / `prototype`，结果无原型。

### `normalizePath(rawPath, prefix?)` / `stripPathPrefix(path, prefix)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `rawPath` | `string` | 原始路径 |
| `prefix` | `string` | 挂载前缀，仅识别 `${prefix}/` 形式 |

**返回值**：`string`。**用途**：去查询串并按需剥前缀；空路径归一为 `/`。

### `parseJsonObject(rawBody, limits?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `rawBody` | `string` | JSON 请求体文本 |
| `limits` | `JsonShapeLimits` | 可选 `{ maxDepth?, maxKeys? }`，默认 8 层 / 200 键 |

**返回值**：`Record<string, unknown>`。**用途**：解析前预扫形状、解析后递归校验；空体返回 `{}`；非法 JSON、非对象、超深或超宽抛 `HttpInputError(400)`。

### `inspectJsonShape(value, depth, counter, limits?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `value` | `unknown` | 待检查值 |
| `depth` | `number` | 起始深度 |
| `counter` | `{ keys: number }` | 累计键计数器 |
| `limits` | `JsonShapeLimits` | 形状上限 |

**返回值**：`string \| null`（错误描述或合法）。**用途**：递归校验深度、键总数与循环引用。

### `parseLimitParam(raw, fallback, max, label?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `raw` | `string \| undefined` | 查询参数原值 |
| `fallback` | `number` | 缺省值，必须为正整数且 ≤ max |
| `max` | `number` | 上限，必须为正整数 |
| `label` | `string` | 错误文案标签，默认 `limit` |

**返回值**：`number`。**用途**：解析分页 limit，超上限截断，非法值抛 400。

### `parsePositiveIntParam(raw, label)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `raw` | `string \| undefined` | 查询参数原值 |
| `label` | `string` | 错误文案标签 |

**返回值**：`number \| null`。**用途**：解析正整数游标；缺省或空串返回 `null`，非法值抛 400。

### `extractBearerToken(authorization)` / `readUserAgent(headers, maxLength?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `authorization` | `string \| undefined` | Authorization 头 |
| `headers` | `Record<string, string>` | 请求头 |
| `maxLength` | `number` | UA 截断长度，默认 120 |

**返回值**：`string \| null` / `string`。**用途**：仅做语法解析，不判断有效性；令牌超 512 字符返回 `null`，UA 按上限截断。

### `resolveClientIp(event, fieldOverride?)` / `normalizeIp(raw)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `event` | `unknown` | 平台事件 |
| `fieldOverride` | `string \| null` | 指定网关字段名，不做候选探测 |
| `raw` | `string` | 待规范化的 IP 文本 |

**返回值**：`string \| null`。**用途**：只读 `requestContext` 的网关注入字段 `sourceIp` / `sourceIP` / `clientIp` / `remoteAddress` / `remoteAddr`，绝不采信客户端可写的转发头；IPv4 去前导零、IPv6 小写、IPv4-mapped 折叠为 IPv4。

### `assertMethodAllowed(method, allowed, message?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `method` | `string` | 请求方法 |
| `allowed` | `readonly string[]` | 允许方法集合 |
| `message` | `string` | 自定义错误文案 |

**返回值**：`void`。**用途**：方法不匹配抛 `HttpInputError(405)`。

### `isRecord(value)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `value` | `unknown` | 待收窄值 |

**返回值**：`value is Record<string, unknown>`。**用途**：排除 `null` 与数组的对象收窄，不保证是纯 JSON 对象。

### `HttpInputError`

| 成员 | 类型 | 说明 |
|------|------|------|
| `constructor` | `(message: string, status = 400)` | 请求输入非法；可传 413 等状态 |
| `status` | `number` | HTTP 状态码 |

---

## 三、响应与 CORS

### `renderResponse(status, payload, extraHeaders?, baseHeaders?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `status` | `number` | HTTP 状态码；204 不输出 body |
| `payload` | `unknown` | 业务载荷，统一 JSON 序列化 |
| `extraHeaders` | `Readonly<Record<string, string>>` | 附加头，按头名大小写不敏感去重，不得覆盖安全基线 |
| `baseHeaders` | `Readonly<Record<string, string>>` | 整套安全头覆盖；默认 `DEFAULT_SECURITY_HEADERS` |

**返回值**：`HttpResponse`（`statusCode` / `headers` / `body` / `isBase64Encoded`）。**用途**：唯一 JSON 序列化出口；序列化失败返回六字段中文兜底包络。

### `renderRawResponse(status, body, contentType, extraHeaders?, baseHeaders?, isBase64Encoded?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `status` | `number` | HTTP 状态码 |
| `body` | `string` | 已构造好的响应体；二进制内容以 base64 给出 |
| `contentType` | `string` | 显式声明的 Content-Type；非法或空值回落为 `application/octet-stream` |
| `extraHeaders` | `Readonly<Record<string, string>>` | 附加头，按头名大小写不敏感去重，不得覆盖安全基线 |
| `baseHeaders` | `Readonly<Record<string, string>>` | 整套安全头覆盖；默认 `DEFAULT_SECURITY_HEADERS` |
| `isBase64Encoded` | `boolean` | 响应体是否为 base64，默认 `false` |

**返回值**：`HttpResponse`。**用途**：不经 JSON 序列化的原始内容出口，仅允许覆盖 Content-Type，其余安全头沿用基线。

### `DEFAULT_SECURITY_HEADERS`

| 头名 | 值 | 用途 |
|------|-----|------|
| `Content-Type` | `application/json; charset=utf-8` | JSON 响应 |
| `X-Content-Type-Options` | `nosniff` | 禁止 MIME 嗅探 |
| `X-Frame-Options` | `DENY` | 禁止嵌套 |
| `Referrer-Policy` | `no-referrer` | 不回传来源 |
| `Cache-Control` | `no-store` | 禁止缓存 |
| `Content-Security-Policy` | `default-src 'none'` | 禁止全部资源加载 |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` | 强制 HTTPS |

### `assertCorsOrigins(origins)` / `resolveCorsHeaders(origin, allowedOrigins)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `origins` / `allowedOrigins` | `readonly string[]` | 精确来源白名单 |
| `origin` | `string \| undefined` | 请求 Origin 头 |

**返回值**：`void` / `Readonly<Record<string, string>>`。**用途**：白名单含 `*` 或非 http(s) 绝对来源时抛错（校验）或返回空头（解析）；命中时返回 `Access-Control-Allow-Origin`、`Vary: Origin` 与暴露的 `Retry-After`。

### `resolvePreflightHeaders(origin, allowedOrigins, requestMethod, requestHeaders)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `origin` | `string \| undefined` | 请求 Origin 头 |
| `allowedOrigins` | `readonly string[]` | 精确来源白名单 |
| `requestMethod` | `string \| undefined` | `Access-Control-Request-Method` |
| `requestHeaders` | `string \| undefined` | `Access-Control-Request-Headers` |

**返回值**：`Readonly<Record<string, string>>`。**用途**：来源命中白名单才回写 `Allow-*` 头；方法与头列表经 token 校验，非法时整项丢弃。

---

## 四、路由

### `createRouteTable<TValue>()`

**返回值**：`RouteTable<TValue>`，提供：

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `register` | `(method: string, pattern: string, value: TValue)` | `void` | 注册路由；支持 `:param` 单段动态参数与末尾 `*rest` 通配段；同方法同路径或同形态不同参数名重复注册抛错 |
| `lookup` | `(method: string, path: string)` | `RouteLookup<TValue>` | 查找命中 `{ hit: { value, params } }` 或未命中 `{ miss: { status: 404 \| 405, allowed } }` |

**用途**：静态路径 Map 精确匹配优先，动态段正则预编译；参数统一解码，控制字符与 `..` 跳转段抛 400。

---

## 五、安全原语

### 密码学工具（`security/crypto`）

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `sha256Hex` | `(input: string \| Uint8Array)` | `string` | SHA-256 十六进制摘要；验签须传收到的原始字节 |
| `hmacSha256Hex` | `(secret: string \| Uint8Array, canonical: string)` | `string` | HMAC-SHA256 十六进制摘要 |
| `isEqualDigest` | `(left: string, right: string)` | `boolean` | 先比长度再常量时间比较；禁止用 `===` 比较摘要 |
| `randomHex` | `(byteLength: number)` | `string` | CSPRNG 随机十六进制串，长度为字节数两倍 |
| `createToken` | `()` | `string` | 32 字节随机凭据（clientSecret / sessionToken 等） |
| `createRequestId` | `()` | `string` | 8 位请求标识 |
| `digestPrefix` | `(digest: string)` | `string` | 摘要前 8 位，用于日志定位 |
| `canonicalJson` | `(value: unknown)` | `string` | 对象键字典序排列、无多余空白的规范化串；数组保持原序 |

### `sanitizeText(value, maxLength?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `value` | `string` | 待脱敏文本 |
| `maxLength` | `number` | 截断长度，默认 200；非法值按默认值处理 |

**返回值**：`string`。**用途**：剔除 ASCII/C1 控制字符与 `U+2028` / `U+2029`，按码点截断；用户可控内容入日志前调用。不得用于请求体原文。

### `runSideEffectSafely(label, task, swallowAll?)` / `runSideEffectDetached(label, task)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `label` | `string` | 失败日志标签 |
| `task` | `() => void \| Promise<void>` | 可跳过副作用 |
| `swallowAll` | `boolean` | 等待版是否吞掉全部异常；默认仅吞 Error，非 Error 重抛 |

**返回值**：`Promise<void>` / `void`。**用途**：失败只降级到 console，不影响主流程；输出经脱敏截断，不含请求体、令牌或环境变量。

---

## 六、实例级缓存与限流

以下能力状态仅在实例内存，多实例时全局上限约为「实例数 × 单实例阈值」。需严格全局一致时使用第七节分布式治理能力。

### `createTtlCache<T>(ttlMs, options?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `ttlMs` | `number` | 有效期毫秒数；非正数按 0 处理（写入即过期） |
| `options.maxEntries` | `number` | 键容量上限，默认 10000 |

**返回值**：`TtlCache<T>`，提供：

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `read` | `(key: string)` | `CacheRead<T>` | 命中判定只看有效性，`null` 也算命中；`stale` 保留最后值供降级 |
| `getOrLoad` | `(key, loader: () => Promise<T>)` | `Promise<T>` | 读取或回源，同键并发回源合并为一次 |
| `set` | `(key, value: T)` | `void` | 写入并刷新有效期 |
| `expire` | `(key: string)` | `void` | 主动过期但保留值 |
| `expireAll` | `()` | `void` | 全部键过期但保留值 |
| `invalidate` | `(key: string)` | `void` | 删除键，下次读取必须回源 |
| `clear` | `()` | `void` | 清空全部键（仅供测试） |

`CacheRead<T>` 为判别联合：`hit: true` 时 `fresh: T`；`hit: false` 时 `fresh: null`，两种情形 `stale` 均为 `T | null`。

### `createRateLimiter(options)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `options.maxEntries` | `number` | 桶容量上限，默认 10000 |
| `options.limited` | `(retryAfterSeconds: number) => Error` | 超限错误构造器，由业务绑定错误码与文案 |

**返回值**：`RateLimiter`，提供 `take(key, qps, burst): void`（消费一枚令牌，不足抛注入错误）与 `reset(): void`。qps 或 burst 非正数时首次调用即拒绝；时钟回拨时不补充令牌。

### `createWindowCounter(options?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `options.maxEntries` | `number` | 键容量上限，默认 10000 |

**返回值**：`WindowCounter`，提供 `bump(key, windowMs): number`（打点并返回窗口内累计次数）、`reset(key): void`、`clear(): void`。窗口长度变化视为重置；命中键刷新 LRU 顺序。

### `createLockoutTable(options?)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `options.maxEntries` | `number` | 键容量上限，默认 10000 |

**返回值**：`LockoutTable`，提供 `lockedUntil(key): number \| null`（未锁定返回 `null`）、`lock(key, lockedUntil): void`、`clear(): void`。已过期锁在容量打满时优先清理。

---

## 七、分布式治理

以下能力状态全部经注入的存储适配器读写，跨实例共享。

### `createIdempotencyManager(options)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `store` | `IdempotencyStore` | 含 `get` / `insert` / `set` / `replaceWhere` 的存储适配器 |
| `recordId` | `(clientId, action, key) => string` | 主键派生 |
| `stuckMs` | `number` | pending 超时阈值，超过后允许 CAS 接管 |
| `expiry` | `(now: number) => number` | 记录过期时间字段值 |
| `missingKey` | `() => Error` | 非幂等动作缺少键时的错误 |
| `conflict` | `(retryAfterSeconds: number) => Error` | 并发冲突错误 |
| `onStuck` | `(id: string) => void` | pending 超时告警回调 |
| `replayFields` | `(action: string) => readonly string[]` | 成功后允许回放的字段白名单 |

**返回值**：`IdempotencyManager`，提供：

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `claim` | `(clientId, action, key, requestId)` | `Promise<ClaimOutcome>` | `claim` / `replay` / `conflict` 三态占位；未登记键一律拒绝 |
| `complete` | `(recordId, requestId, action, data)` | `Promise<void>` | 按白名单写回 done 状态 |
| `fail` | `(recordId, requestId, errorCode)` | `Promise<void>` | 写回 failed 状态 |

写回以 `requestId` 做 CAS 条件，旧请求迟到不覆盖被接管的新状态。

### `createQuotaManager<TTier>(options)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `store` | `QuotaStore` | 含 `get` / `insert` / `inc` / `incWhereLessThan` / `decIfExists` / `remove` |
| `limits` | `Readonly<Record<TTier, number>>` | 各档日限额 |
| `scarceTiers` | `readonly TTier[]` | 稀缺档集合，走「预留 → 执行 → 回滚」 |
| `quotaId` | `(tier, now) => string` | 主计数主键派生 |
| `reserveId` | `(tier, idempotencyKey, now) => string` | 预留记录主键派生 |
| `nextDayExpiry` | `(now: number) => number` | 记录过期时间 |
| `secondsUntilNextDay` | `(now: number) => number` | 重试等待秒数 |
| `limited` | `(retryAfterSeconds, message) => Error` | 超限错误构造器 |
| `noQuotaMessage` | `(tier: TTier) => string` | 无额度文案 |

**返回值**：`QuotaManager<TTier>`，提供 `consume(tier, idempotencyKey): Promise<QuotaClaim>`（返回含 `release()` 的回滚句柄）与 `readCount(tier): Promise<number>`。所有档位统一用条件自增原子判限，回滚用条件自减，文档不存在或计数为 0 时不写入。

### `createCircuitBreaker(options)`

| 参数 | 类型 | 说明 |
|------|------|------|
| `store` | `CircuitStore` | 含 `get` / `set` / `insert` / `updateWhere` / `remove` |
| `cacheTtlMs` | `number` | 状态缓存 TTL |
| `recordId` | `(scope: string) => string` | 主键派生 |
| `openDurationMs` | `(kind, errcode) => number \| null` | 各类型失败的打开时长；`null` 表示不熔断 |
| `networkFailureThreshold` | `number` | 网络错误连续失败阈值 |
| `networkFailureMs` | `number` | 网络错误打开时长 |
| `probeTimeoutMs` | `number` | 半开探测超时 |
| `circuitOpen` | `(retryAfterSeconds: number) => Error` | 熔断中错误构造器 |

**返回值**：`CircuitBreaker`，提供：

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `assertClosed` | `(scopes: readonly string[])` | `Promise<void>` | 熔断中抛错；到期仅放行一个探测请求 |
| `success` | `(scopes: readonly string[])` | `Promise<void>` | 清除熔断记录 |
| `failure` | `(scopes, errcode, kind)` | `Promise<void>` | 累计失败，达阈值打开；首次写入用原子 `insert` |
| `reset` | `()` | `void` | 清空本地缓存 |

`CircuitFailureKind` 取 `'permission' | 'quota' | 'network' | 'business'`，由调用方决定失败分类。

---

## 八、跨函数契约（`shared/`）

### `envelope`

六字段包络恒定：`ok` / `requestId` / `action` / `data` / `error` / `meta`。

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `okEnvelope` | `(requestId, data, meta, action?)` | `Envelope<TData, TCode>` | 成功包络，`error` 恒为 `null` |
| `failEnvelope` | `(requestId, action, error, meta)` | `Envelope<TData \| null, TCode>` | 业务失败包络，`data` 恒为 `null` |
| `internalEnvelope` | `(requestId, message, meta, action?)` | `Envelope<TData \| null, 'INTERNAL_ERROR'>` | 顶层异常兜底，不携带内部细节 |

`EnvelopeError<TCode>` 字段：`code`、`errcode`（`null` 表示网络层失败）、`message`、`retryable`、可选 `retryAfterSeconds`。`EnvelopeMeta` 字段：`attempts`、`durationMs`。

### `error-normalizer`

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `createEnvelopeNormalizer` | `(options: { mapError, fallback })` | `(error, scope) => NormalizedFailure<TPayload>` | `mapError` 抛错时改走 `fallback`；两者都失败由入口工厂二次兜底接管 |

`NormalizedFailure<TPayload>` 字段：`status`、`payload`。

### `request-log`

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `createConsoleRequestLogger` | `(scope: string, sink?: Pick<Console, 'log'>)` | `RequestLogger` | 输出单行 JSON，字段固定为 `requestId` / `status` / `ok` / `durationMs` / `errorCode` / `clientIp` / `clientId` / `action` / `method` / `path` / `bodyBytes`，不得写入请求体、请求头、令牌或环境变量 |

### `env-probe`

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `probeEnv` | `(env: Record<string, string \| undefined>, spec: EnvProbeSpec)` | `EnvProbeResult` | 按必填/可选清单判定配置就绪度；只返回缺失项名称，绝不回显取值 |

`EnvProbeSpec` 字段：`required?`、`optional?`、`validate?`。`EnvProbeResult` 字段：`ready`、`missingKeys`。

### 常量与判定

| 模块 | 导出 | 类型 | 用途 |
|------|------|------|------|
| `collections` | `SHARED_COLLECTIONS` | `{ clients, pairings, sessions, nonces }` | 共享鉴权集合名（`cb_` 前缀） |
| `number` | `isStrictPositiveInt(raw)` | `(string) => boolean` | 严格正整数判定，拒绝宽松截断与安全整数溢出 |

---

## 九、HTTP 适配层（`http/server`，单独导入）

| 接口 | 参数 | 返回值 | 用途 |
|------|------|--------|------|
| `startHttpServer` | `(entry: HttpEntry, port = 9000)` | `Server` | 启动 SCF Web 函数 HTTP 服务，监听 `0.0.0.0`；请求体硬上限 8 MiB，慢连接 30 秒超时 |
| `toHttpEvent` | `(request: IncomingMessage)` | `Promise<HttpEvent>` | 把 Node 请求归一为平台事件；path 与 query 拆开填充，来源 IP 只取 socket |
| `writeResponse` | `(response: ServerResponse, result: HttpResponse)` | `void` | 校验全部响应头后写回；头名/头值非法时整条拒绝 |

适配层自身异常经 `renderResponse` 与 `internalEnvelope` 输出六字段包络，只回固定文案，不回显原始错误文本。

---

## 十、类型索引

`middleware` 汇总出口导出的类型：`CompletionInput`、`HttpFunctionOptions`、`RenderInput`、`ScopeSeed`、`CacheRead`、`TtlCache`、`TtlCacheOptions`、`JsonShapeLimits`、`RequestBuildOptions`、`CloudFunctionRequest`、`DispatchResult`、`HttpEvent`、`HttpResponse`、`RequestScopeBase`、`HttpGuard`、`RateLimiter`、`RateLimiterOptions`、`LockoutTable`、`LockoutTableOptions`、`WindowCounter`、`WindowCounterOptions`、`IdempotencyManager`、`IdempotencyOptions`、`IdempotencyStore`、`ClaimOutcome`、`IdempotencyStatus`、`CircuitBreaker`、`CircuitBreakerOptions`、`CircuitStore`、`CircuitRecord`、`CircuitFailureKind`、`QuotaManager`、`QuotaOptions`、`QuotaStore`、`QuotaClaim`、`QuotaTier`。

`core` 出口导出的类型：`DefineFunctionOptions`、`RouteContext`、`RouteDefinition`、`RouteHandler`、`PipelineContext`、`PipelineMiddleware`、`RouteLookup`、`RouteMatch`、`RouteMiss`、`RouteTable`、`Scheduler`、`SchedulerOptions`、`SchedulerSummary`、`ScheduledTask`、`TaskContext`、`TaskFailure`、`TaskLockStore`、`TaskResult`、`TaskSkipReason`、`TaskStatus`、`TimerEvent`。
