# 云函数中间件（cloudbase/packages/runtime/src/middleware）

云函数共享源码层：顶层提供 HTTP 传输能力（事件归一、请求解析、统一响应、来源 IP、前置守卫链、入口编排）与通用安全原语（摘要 / HMAC / 常量时间比较 / 随机标识 / 日志脱敏 / 实例滑动窗口计数 / 实例锁定表 / TTL 缓存 / 副作用安全执行 / 认证头解析 / 请求方法校验）；`security/` 提供锁定表与治理工厂，把窗口计数、幂等、配额、熔断等横切机制收口，业务侧只注入阈值、存储、错误与文案。业务函数直接 import 复用，不得各自再实现一份主流程或安全工具。

本目录是**源码模块**，不是独立部署的云函数：`scripts/build/build-functions.mjs` 用 esbuild 打包时会把相对路径 import 的中间件一并内联进 `.cloudbase/<函数名>/index.js`，部署包形态不变。

安全能力的分层边界、已完成项与待补强项见 [`docs/middleware-security.md`](../../../../docs/middleware-security.md)：HTTP 层通用能力、不带业务语义的安全原语与通用运行时基础设施（TTL 缓存、副作用降级）放在本目录顶层；设备鉴权的签名协议、会话、授权由 `packages/device-auth` 承载；业务阈值与文案留在各函数。

## 目录与职责

```
middleware/
├── index.ts               # 汇总出口（例外：server.ts 直连 http/server，不经此入口）
├── app-factory.ts         # createHttpFunction：解析 → 守卫 → 分发 → 错误归一 → 日志 → 响应（入口第二参数透传 createScope）
├── middleware-chain.ts    # runGuards / HttpGuard：前置守卫串行链
├── errors.ts              # HttpInputError：400 缺省，405 由方法校验指定
├── guards.ts              # isRecord：排除 null 与数组的普通对象收窄
├── bounded-table.ts       # DEFAULT_MAX_ENTRIES + evictOldestEntry：有界表共享容量与淘汰
├── cache/
│   └── ttl-cache.ts       # createTtlCache：有效期判定 + stale 兜底 + 主动失效 + LRU 淘汰
├── http/
│   ├── types.ts           # HttpEvent / HttpResponse / CloudFunctionRequest / DispatchResult / RequestScopeBase
│   ├── auth-headers.ts    # extractBearerToken / readUserAgent：只做语法解析，不判有效性
│   ├── cors.ts            # resolveCorsHeaders / resolvePreflightHeaders：来源白名单精确匹配，禁止 *
│   ├── ip.ts              # normalizeIp / resolveClientIp（只读 requestContext 网关字段）
│   ├── method.ts          # assertMethodAllowed：路径方法白名单，不匹配抛 405 输入错误
│   ├── request.ts         # 头/路径/查询归一、请求体解码计量、JSON 形状校验、分页参数
│   ├── response.ts        # DEFAULT_SECURITY_HEADERS + renderResponse（唯一序列化点）
│   └── server.ts          # startHttpServer：Web 函数直连适配（不经 index.ts 出口，异常分支也经 renderResponse 输出安全头）
└── security/
    ├── circuit-breaker.ts # createCircuitBreaker：账号级/动作级熔断，存储由业务注入
    ├── crypto.ts          # sha256Hex / hmacSha256Hex / isEqualDigest / randomHex / canonicalJson 等原语
    ├── fail-safe.ts       # runSideEffectSafely / runSideEffectDetached：可跳过副作用的失败降级
    ├── idempotency.ts     # createIdempotencyManager：三状态幂等占位、重放与 pending 超时 CAS 接管
    ├── lockout.ts         # createLockoutTable：不落库的实例锁定表，容量淘汰复用 bounded-table
    ├── quota.ts           # createQuotaManager：按档位条件自增原子判限，consume 返回回滚句柄（稀缺档预留）
    ├── rate-limiter.ts    # createRateLimiter：实例内令牌桶
    ├── sanitize.ts        # sanitizeText：日志文本控制字符剔除与截断
    └── window-counter.ts  # createWindowCounter：实例内滑动窗口计数 + 容量上限淘汰
```

## 依赖与配置

- 运行时依赖：仅 Node 内置 `node:crypto`（请求标识、摘要、HMAC、常量时间比较）、`node:http`（Web 函数直连适配层）与 `Buffer`，无第三方包，`package.json` 无需新增依赖。
- 构建依赖：无需改动 `scripts/build/build-functions.mjs`；esbuild 的 `bundle` 会自动把相对路径 import 的 TS 源码内联。
- 类型检查：根 `tsconfig.json` 的 `include` 已加入 `packages/runtime/src/**/*.ts`；函数自身的 `tsconfig.json` 按所在层级把 `rootDir` 指向仓库根。
- 环境变量：中间件自身不读取任何环境变量；需要环境配置的能力（来源 IP 字段名、设备鉴权主密钥与签名窗口）由业务通过配置对象或选项注入。

## 接入方式

示例中 `MyPayload`、`config`、`handleRoute`、`toFailure` 由业务提供。

```ts
import {
    type CloudFunctionRequest,
    createHttpFunction,
    type DispatchResult,
    parseJsonObject,
    type ScopeSeed,
} from '../../packages/runtime/src/middleware'

interface Scope extends ScopeSeed {
    clientIp: string | null
    bodyBytes: number
    bodyDigest: string
}

export const main = createHttpFunction<Scope, MyPayload>({
    pathPrefix: '/my-fn',
    createScope: (seed) => ({ ...seed, clientIp: null, bodyBytes: 0, bodyDigest: '' }),
    guards: [
        // 业务守卫按声明顺序串行执行，抛错即中断分发
    ],
    dispatch: async (request: CloudFunctionRequest, scope): Promise<DispatchResult<MyPayload>> => {
        const body = parseJsonObject(request.rawBody) // 非法 JSON 抛 HttpInputError
        return handleRoute(request, body, scope)
    },
    // 把中间件错误与业务错误统一映射为响应；必须返回，不得再抛
    normalizeError: (error, scope) => toFailure(error, scope),
})
```

### 可选能力

| 选项 | 缺省 | 说明 |
|------|------|------|
| `guards` | 空数组 | 前置守卫链，按声明顺序串行执行，抛错即中断分发 |
| `pathPrefix` | 不剥 | 挂载前缀，仅识别 `${prefix}/` 形式（`/fn` 本身不剥） |
| `securityHeaders` | `DEFAULT_SECURITY_HEADERS` | 整套响应头覆盖，不要只覆盖单条 |
| `corsOrigins` | 空数组 | 跨域来源白名单，精确匹配；数组形态含 `*` 或非法来源时在构造期直接抛错（`assertCorsOrigins`）；可传函数延迟读配置 |
| `createRequestId` | 8 位十六进制 | 请求标识生成器 |
| `digestBody` | 空串 | 请求体摘要，需在日志定位时注入 |
| `maxBodyBytes` | `DEFAULT_MAX_BODY_BYTES`（5.5 MiB） | 请求体字节上限，超限在解析阶段抛 413 输入错误 |
| `resolveClientIp` | 网关候选字段探测 | 需要固定字段名时注入读配置的包装 |
| `resolveResponseHeaders` | 无 | 按分发结果附加头（如 `Retry-After`） |
| `onCompleted` | 无 | 响应渲染前写请求日志；入参含 `method` / `path`，异常被吞掉，不影响响应 |
| `shouldAwaitCompletion` | false | 是否等待完成钩子结束；审计落库类函数应开启，避免实例冻结丢日志 |

## 行为约束

- 所有分支必须经 `renderResponse` 返回，保证状态码、响应头与 body 形态一致。
- 声明式入口（`core/define-function.ts`）的每条路由支持可选 `guards`：命中路由后、管道之后、handler 之前串行执行，用于按端点声明鉴权；路由未命中时不执行路由级守卫。全局 `guards` 仍在路由匹配之前执行，只放与端点无关的检查。
- 错误归一由业务注入：中间件只抛 `HttpInputError`（解析 400、方法 405），业务负责映射成自己的错误码与文案。
- 请求体不在工厂内强制解析：需要 JSON 的分支自行调用 `parseJsonObject`，因此健康检查等无 body 端点不会被 body 解析拖慢。
- 请求体超过 `maxBodyBytes` 时在归一阶段抛 413，不会进入守卫与分发；该判定先于 JSON 解析，避免超大体积占用实例内存。
- `OPTIONS` 预检在守卫之前短路返回 204（无 body），只回显浏览器声明的方法与头；来源不在白名单时不回写任何 `Allow-*` 头。
- 请求头对象保持可变（业务解析阶段可写入标记），其余请求字段只读。
- 中间件不得反向 import 任何云函数的 `lib`/`types`，否则会把某个函数的业务代码带进其它函数的部署包。
