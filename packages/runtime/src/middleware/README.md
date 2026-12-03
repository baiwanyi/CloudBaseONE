# 云函数中间件（cloudbase/packages/runtime/src/middleware）

云函数共享源码层：顶层提供 HTTP 传输能力（事件归一、请求解析、统一响应、来源 IP、前置守卫链、入口编排）与通用安全原语（摘要 / HMAC / 常量时间比较 / 随机标识 / 日志脱敏 / 实例滑动窗口计数 / 实例锁定表 / TTL 缓存 / 副作用安全执行 / 认证头解析 / 请求方法校验）；`security/` 提供 IP 闸门、持久化日志与锁定表工厂，把两阶段封禁、批量落库、窗口计数等横切机制收口，业务侧只注入阈值、集合、错误与文案；子目录 `device/` 承载共享设备鉴权域（配对、会话、验签、授权）。业务函数直接 import 复用，不得各自再实现一份主流程或安全工具。

本目录是**源码模块**，不是独立部署的云函数：`scripts/build/build-functions.mjs` 用 esbuild 打包时会把相对路径 import 的中间件一并内联进 `dist/<函数名>/index.js`，部署包形态不变。

安全能力的分层边界、已完成项与待补强项见 [`docs/middleware-security.md`](../docs/middleware-security.md)：HTTP 层通用能力、不带业务语义的安全原语与通用运行时基础设施（TTL 缓存、副作用降级）放在本目录顶层；设备鉴权的签名协议、会话、授权放在 `device/` 子目录；公众号密钥、配额阈值、IP 名单、熔断、幂等、Token 等业务语义留在各函数。

## 目录与职责

```
middleware/
├── index.ts               # 汇总出口（例外：server.ts 直连 http/server，不经此入口）
├── app-factory.ts         # createHttpFunction：解析 → 守卫 → 分发 → 错误归一 → 日志 → 响应
├── middleware-chain.ts    # runGuards / HttpGuard：前置守卫串行链
├── errors.ts              # HttpInputError：400 缺省，405 / 413 由方法校验与体积守卫指定
├── guards.ts              # isRecord：排除 null 与数组的普通对象收窄
├── bounded-table.ts       # DEFAULT_MAX_ENTRIES + evictOldestEntry：有界表共享容量与淘汰
├── device/                # 共享设备鉴权域：authorization / lockout / session-manager / signature（见「设备鉴权域」）
├── cache/
│   └── ttl-cache.ts       # createTtlCache：有效期判定 + stale 兜底 + 主动失效 + LRU 淘汰
├── http/
│   ├── types.ts           # HttpEvent / HttpResponse / CloudFunctionRequest / DispatchResult / RequestScopeBase
│   ├── auth-headers.ts    # extractBearerToken / readUserAgent：只做语法解析，不判有效性
│   ├── body-guard.ts      # createBodySizeGuard：Content-Length 预检 + 实际字节复核，超限 413
│   ├── cors.ts            # resolveCorsHeaders：来源白名单精确匹配，禁止 *
│   ├── ip.ts              # normalizeIp / resolveClientIp（只读 requestContext 网关字段）
│   ├── method.ts          # assertMethodAllowed：路径方法白名单，不匹配抛 405 输入错误
│   ├── request.ts         # 头/路径/查询归一、请求体解码计量、JSON 形状校验、分页参数
│   ├── response.ts        # DEFAULT_SECURITY_HEADERS + renderResponse（唯一序列化点）
│   └── server.ts          # startHttpServer：Web 函数直连适配（不经 index.ts 出口）
└── security/
    ├── crypto.ts          # sha256Hex / hmacSha256Hex / isEqualDigest / randomHex / canonicalJson 等原语
    ├── fail-safe.ts       # runSideEffectSafely / runSideEffectDetached：可跳过副作用的失败降级
    ├── ip-guard.ts        # createIpGuard：两阶段闸门、阶梯封禁与名单 CRUD，存储/错误/阈值由业务注入
    ├── lockout.ts         # createLockoutTable：不落库的实例锁定表，容量淘汰复用 bounded-table
    ├── persistent-logger.ts # createPersistentLogger：批量入队、脱敏、TTL 与失败降级，writer 由业务注入
    ├── sanitize.ts        # sanitizeText：日志文本控制字符剔除与截断
    └── window-counter.ts  # createWindowCounter：实例内滑动窗口计数 + 容量上限淘汰
```

## 依赖与配置

- 运行时依赖：仅 Node 内置 `node:crypto`（请求标识、摘要、HMAC、常量时间比较）、`node:http`（Web 函数直连适配层）与 `Buffer`，无第三方包，`package.json` 无需新增依赖。
- 构建依赖：无需改动 `scripts/build/build-functions.mjs`；esbuild 的 `bundle` 会自动把相对路径 import 的 TS 源码内联。
- 类型检查：`cloudbase/tsconfig.json` 的 `include` 已加入 `packages/runtime/src/middleware/**/*.ts`（含 `device/`）；函数自身的 `tsconfig.json` 按所在层级把 `rootDir` 指向 `cloudbase/`。
- 环境变量：中间件自身不读取任何环境变量；需要环境配置的能力（体积上限、来源 IP 字段名、设备鉴权主密钥与签名窗口）由业务通过配置对象或选项注入。
- 设备鉴权域：`device/types.ts` 只从 `packages/runtime/src/shared/envelope` 取 `EnvelopeError` 类型作为契约，不引入业务包络构造器；实例的失败计数与锁表随函数实例隔离。

## 接入方式

示例中 `MyPayload`、`config`、`handleRoute`、`toFailure` 由业务提供。

```ts
import {
    type CloudFunctionRequest,
    createBodySizeGuard,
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
        createBodySizeGuard(() => config.maxBodyBytes),
        // 业务守卫可继续追加，按声明顺序串行执行，抛错即中断分发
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
| `corsOrigins` | 空数组 | 跨域来源白名单，精确匹配；含 `*` 时整项不生效；可传函数延迟读配置 |
| `createRequestId` | 8 位十六进制 | 请求标识生成器 |
| `digestBody` | 空串 | 请求体摘要，需在日志定位时注入 |
| `resolveClientIp` | 网关候选字段探测 | 需要固定字段名时注入读配置的包装 |
| `resolveResponseHeaders` | 无 | 按分发结果附加头（如 `Retry-After`） |
| `onCompleted` | 无 | 响应渲染前写请求日志；异常被吞掉，不影响响应 |

## 行为约束

- 所有分支必须经 `renderResponse` 返回，保证状态码、响应头与 body 形态一致。
- 错误归一由业务注入：中间件只抛 `HttpInputError`（解析 400、方法 405、体积 413），业务负责映射成自己的错误码与文案。
- 请求体不在工厂内强制解析：需要 JSON 的分支自行调用 `parseJsonObject`，因此健康检查等无 body 端点不会被 body 解析拖慢。
- 请求头对象保持可变（业务解析阶段可写入标记），其余请求字段只读。
- 中间件不得反向 import 任何云函数的 `lib`/`types`，否则会把某个函数的业务代码带进其它函数的部署包；`device/` 只从 `packages/runtime/src/shared/envelope` 取错误类型，不引入业务包络构造器。

## 设备鉴权域（middleware/device）

独立于公众号业务的设备配对与会话鉴权模块。统一 `cloudbase` 云函数与公众号函数都通过本模块校验请求，函数之间不互相引用。

### 边界

- 负责：配对码、设备凭据、会话签发与轮换、Bearer 会话校验、签名校验、设备列表与吊销、动作授权。
- 不负责：公众号业务动作、云开发管理 API、环境变量读取、具体数据库驱动初始化。
- 配置由调用方从自身 `lib/config.ts` 读取后注入；数据库能力通过 `DeviceAuthStore` 注入。

### 部署约定

- 共用设备鉴权集合来自公共设置 `SHARED_COLLECTIONS`（`cb_*`），公众号专属集合使用 `wx_*`。
- 对外端点由统一 `cloudbase` 云函数承载：`/cloudbase/device/auth.*`，公众号函数不再暴露鉴权端点。
- 错误码沿用 `AUTH_INVALID` / `AUTH_REVOKED` / `AUTH_FORBIDDEN` / `RATE_LIMITED` 等平台统一值。

### 安全约束

- 令牌与刷新令牌只以摘要落库，客户端凭据只存 AES-256-GCM 密文。
- refresh 轮换后旧会话立即作废；旧刷新令牌重用会吊销该设备全部会话。
- 动作授权默认拒绝，裸 `*` 视为非法配置。
- 不记录、不回显令牌、密钥、环境变量与数据库原始错误。
