# 云函数中间件（cloudbase/middleware）

从 `wechat` 入口抽取的 HTTP 层通用能力：事件归一、请求解析、统一响应、来源 IP、前置守卫链、声明式路由、入口编排，以及跨函数共用的安全能力（摘要 / HMAC / 常量时间比较 / 随机标识 / 日志脱敏 / 实例滑动窗口计数 / TTL 缓存 / 副作用安全执行 / 认证头解析 / 请求方法校验）。新增云函数直接复用本模块，无需再抄一遍主流程，也不得各自再实现一份安全工具函数。

本目录是**源码模块**，不是独立部署的云函数：`scripts/build-functions.mjs` 用 esbuild 打包时会把相对路径 import 的中间件一并内联进 `dist/<函数名>.js`，部署包形态不变。

安全能力的分层边界、已完成项与待补强项见 [SECURITY.md](./SECURITY.md)：HTTP 层通用能力、不带业务语义的安全原语与通用运行时基础设施（TTL 缓存、副作用降级）放在本目录；签名协议、会话、授权、密钥、配额阈值、IP 名单、熔断、幂等、Token 等业务语义留在各函数。

## 目录与职责

```
middleware/
├── index.ts               # 汇总出口（唯一引用入口）
├── app-factory.ts         # createHttpFunction：解析 → 守卫 → 分发 → 错误归一 → 日志 → 响应
├── middleware-chain.ts    # runGuards / HttpGuard：前置守卫串行链
├── router.ts              # createRouter：静态 O(1) + :param 动态路由
├── errors.ts              # HttpInputError：解析层的 400 / 405 语义，不绑定业务错误码
├── SECURITY.md            # 安全设计：分层边界、已完成的 HTTP 层安全能力、待补强项
├── cache/
│   └── ttl-cache.ts       # createTtlCache：有效期判定 + stale 兜底 + 主动失效 + 容量淘汰
├── http/
│   ├── types.ts           # HttpEvent / HttpResponse / CloudFunctionRequest / DispatchResult / RequestScopeBase
│   ├── auth-headers.ts    # extractBearerToken / readUserAgent：只做语法解析，不判有效性
│   ├── body-guard.ts      # createBodySizeGuard：Content-Length + 实际字节双判
│   ├── cors.ts            # resolveCorsHeaders：来源白名单精确匹配，禁止 *
│   ├── ip.ts              # normalizeIp / resolveClientIp（只读 requestContext 网关字段）
│   ├── method.ts          # assertMethodAllowed：路径方法白名单，不匹配抛 405 输入错误
│   ├── request.ts         # 头/路径/查询归一、请求体解码计量、JSON 形状校验、分页参数
│   └── response.ts        # DEFAULT_SECURITY_HEADERS + renderResponse（唯一序列化点）
└── security/
    ├── crypto.ts          # sha256Hex / hmacSha256Hex / isEqualDigest / randomHex / canonicalJson 等原语
    ├── fail-safe.ts       # runSideEffectSafely / runSideEffectDetached：可跳过副作用的失败降级
    ├── sanitize.ts        # sanitizeText：日志文本控制字符剔除与截断
    └── window-counter.ts  # createWindowCounter：实例内滑动窗口计数 + 容量上限淘汰
```

## 依赖与配置

- 运行时依赖：仅 Node 内置 `node:crypto`（请求标识、摘要、HMAC、常量时间比较）与 `Buffer`，无第三方包，`package.json` 无需新增依赖。
- 构建依赖：无需改动 `build.mjs`；esbuild 的 `bundle` 会自动把相对路径 import 的 TS 源码内联。
- 类型检查：`cloudbase/tsconfig.json` 的 `include` 已加入 `middleware/**/*.ts`，函数自身的 `tsconfig.json` 需把 `rootDir` 上提到 `cloudbase/`（`wechat` 已如此配置）。
- 环境变量：中间件自身不读取任何环境变量；需要环境配置的能力（体积上限、来源 IP 字段名）由业务通过选项注入。

## 接入方式

```ts
import { type CloudFunctionRequest, createHttpFunction, type ScopeSeed } from '../../middleware'

interface Scope {
    requestId: string
    startedAt: number
    clientIp: string | null
    bodyBytes: number
    bodyDigest: string
    // ...业务字段
}

export const main = createHttpFunction<Scope, MyPayload>({
    pathPrefix: '/my-fn',
    createScope: (seed: ScopeSeed): Scope => ({
        ...seed,
        clientIp: null,
        bodyBytes: 0,
        bodyDigest: '',
    }),
    guards: [
        // 体积、鉴权、限流等前置检查，按声明顺序执行，抛业务错误即中断
        async (request, scope): Promise<void> => {
            await verifyCredential(request.headers, scope)
        },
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
| `pathPrefix` | 不剥 | 挂载前缀，仅识别 `${prefix}/` 形式（`/fn` 本身不剥） |
| `securityHeaders` | `DEFAULT_SECURITY_HEADERS` | 整套响应头覆盖，不要只覆盖单条 |
| `corsOrigins` | 空数组 | 跨域来源白名单，精确匹配；含 `*` 时整项不生效 |
| `createRequestId` | 8 位十六进制 | 请求标识生成器 |
| `digestBody` | 空串 | 请求体摘要，需在日志定位时注入 |
| `resolveClientIp` | 网关候选字段探测 | 需要固定字段名时注入读配置的包装 |
| `resolveResponseHeaders` | 无 | 按分发结果附加头（如 `Retry-After`） |
| `onCompleted` | 无 | 响应渲染前写请求日志；异常被吞掉，不影响响应 |

### 路由表（可选）

```ts
import { createRouter } from '../../middleware'

const router = createRouter<Scope, MyPayload>([
    { method: 'GET', path: '/v1/health', handler: healthHandler },
    { method: 'DELETE', path: '/v1/devices/:clientId', handler: removeDevice },
])

const match = router.match(request.method, request.path)
```

路由只做 method + path 匹配，鉴权与限流交给 `guards`；同一 method + path 重复注册只保留首次并告警。

## 行为约束

- 所有分支必须经 `renderResponse` 返回，保证状态码、响应头与 body 形态一致。
- 错误归一由业务注入：中间件只抛 `HttpInputError`（400 语义），业务负责映射成自己的错误码与文案。
- 请求体不在工厂内强制解析：需要 JSON 的分支自行调用 `parseJsonObject`，因此健康检查等无 body 端点不会被 body 解析拖慢。
- 请求头对象保持可变（业务解析阶段可写入标记），其余请求字段只读。
- 中间件不得反向 import 任何云函数的 `lib`/`types`，否则会把某个函数的业务代码带进其它函数的部署包。

## 迁移对照（wechat）

| 原位置 | 现位置 |
|--------|--------|
| 函数 `index.ts` 的 `renderResponse` / `RESPONSE_HEADERS` | `http/response.ts`，`index.ts` 重导出保持测试入口 |
| `normalizeHeaders` / `normalizePath` / `readRawBody` | `http/request.ts` |
| `inspectJsonShape` / `parseJsonObject` / `parseLimit` / `parseCursor` | `http/request.ts`（`parseLimitParam` / `parsePositiveIntParam`） |
| `lib/ipGuard.ts` 的 `normalizeIp` / `resolveClientIp` | `http/ip.ts`，`ipGuard.ts` 重导出并注入配置字段名 |
| `main` 的解析 → 体积 → IP 阶段一 → 分发 → 兜底 → 日志 | `app-factory.ts` 的 `createHttpFunction`，业务只保留作用域、守卫、分发与错误映射 |
| `index.ts` 的 `readBearerToken` 语法解析、`readUserAgent` | `http/auth-headers.ts`，业务只保留「缺失 / 畸形」到业务错误码的映射 |
| `index.ts` 各端点的 `method !== 'X'` 分支（共 12 处） | `http/method.ts` 的 `assertMethodAllowed`，405 在业务错误归一阶段映射为 `METHOD_NOT_ALLOWED` |
| `lib/crypto.ts` 的摘要 / HMAC / 随机串 / 请求标识 / 常量时间比较 / `canonicalJson` | `security/crypto.ts`，`lib/crypto.ts` 重导出保持引用路径 |
| `lib/logger.ts` 的 `sanitizeText` | `security/sanitize.ts`，`lib/logger.ts` 重导出 |
| `lib/ipGuard.ts` 的实例滑动窗口与容量淘汰 | `security/window-counter.ts`，业务只保留阈值与封禁时长 |
| `lib/auth.ts` 的签名失败窗口计数 | `security/window-counter.ts`，业务只保留锁定到期时间 |
| `lib/store.ts` 的本地 `isRecord` | `guards.ts` |
| `wechat/types.ts` 的 `HttpEvent` / `HttpResponse` | `http/types.ts`，`types.ts` 重导出保持测试入口 |
| `lib/ipGuard.ts` 名单缓存、`lib/circuit.ts` 状态缓存、`lib/store.ts` 只读档案缓存 | `cache/ttl-cache.ts`，`store` 用 `read` 的 stale 字段保留只读降级语义 |
| `lib/guard.ts` / `lib/session.ts` / `lib/token.ts` / `lib/logger.ts` 的 6 处「吞 Error、非 Error 重抛」 | `security/fail-safe.ts` 的 `runSideEffectSafely`；密钥双槽解密的 try/catch 属协议分支，保留原样 |
| `app-factory.ts` 的 `runHookSafely` | `runSideEffectDetached`，完成钩子异常仍不影响已生成响应 |

迁移后请求包络、错误码、HTTP 状态、安全响应头与日志字段均未变化，`__tests__/cloudbase/unit/envelope.test.ts` 全部用例保持通过。
