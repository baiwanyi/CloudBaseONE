# 中间件安全设计（HTTP 层通用能力）

> **依据**：历史安全清单与实施方案（原 `docs/plan/` 目录，已随公众号业务移除而归档）。
> **范围判定**：只把「所有云函数都需要、且不感知业务语义」的安全能力放进 `cloudbase/packages/runtime/src/middleware`。签名、会话、授权、密钥、配额、IP 策略、熔断、幂等、Token、上传魔数、审计与隐私政策属于业务层，留在各云函数的 `lib/`，不得下沉。
> **状态口径**：已完成 = 代码已落地且可由单测/集成测试覆盖；未完成 = 清单有要求但代码尚未实现或实现未闭环；不下沉 = 清单有要求但归属业务/部署层。

## 1. 分层边界

| 层 | 安全职责 | 归属 |
|---|---|---|
| HTTP 中间件层 | 事件归一、头/路径/查询串净化、请求体计量与 JSON 形状限制、来源 IP 取值、请求方法校验、认证头语法解析、统一响应出口与安全响应头、守卫链、路由匹配 | `cloudbase/packages/runtime/src/middleware` |
| 安全原语层 | 摘要 / HMAC / 常量时间比较 / 随机标识 / 规范化 JSON、日志文本脱敏、实例滑动窗口计数、副作用失败降级 | `cloudbase/packages/runtime/src/middleware/security` |
| 通用基础设施层 | 实例内 TTL 缓存（有效期判定、stale 兜底、主动失效、容量淘汰） | `cloudbase/packages/runtime/src/middleware/cache` |
| 业务鉴权层 | 签名协议与时间窗、会话校验、授权、失败锁定、nonce、配对 | `packages/device-auth/src`（`signature.ts`、`service.ts`、`verify.ts`、`session-manager.ts`） |
| 业务准入层 | 设备 QPS 固定窗口、配对准入、失败锁定（均落库、跨实例共享）、日配额、上游熔断、幂等 | 业务函数自行实现：除幂等外均已启用；过期治理文档在 `platform.init` 时按 `expireAt` 条件删除 |
| 部署/网关层 | 单入口暴露、数据库内网、安全组、HSTS、集合权限、产物校验 | `cloudbaserc.json`、部署手册 |

**硬约束**：中间件不得反向 import 任何云函数的 `lib` 或 `types`；不得读取 `process.env`（配置由业务注入）；运行时只依赖 Node 内置模块。业务函数不得再各自实现摘要、常量时间比较、随机串、日志脱敏、窗口计数、TTL 缓存、副作用降级、Bearer 解析或方法校验——这些一律从本目录取用。

## 2. 已完成的中间件安全能力

| 清单条款 | 能力 | 实现位置 | 覆盖的自检项 |
|---|---|---|---|
| 6.6 响应头 | 6 项默认安全头（`Content-Type` / `nosniff` / `X-Frame-Options:DENY` / `Referrer-Policy:no-referrer` / `Cache-Control:no-store` / `CSP default-src 'none'`），全部业务分支与 Node HTTP 适配层的异常分支都经 `renderResponse` 单一出口 | `http/response.ts` 的 `DEFAULT_SECURITY_HEADERS`、`renderResponse` | S-3、S-17 |
| 6.6 / S-9 | 响应头整套覆盖能力（`securityHeaders` 选项），业务可替换但默认收紧 | `app-factory.ts` 的 `securityHeaders` | S-9 |
| 5.2.7 / S-20 | 来源 IP 只从 `requestContext` 候选字段读取，**绝不读** `X-Forwarded-For` / `X-Real-IP`；IPv4 去前导零、IPv6 小写、IPv4-mapped 折叠、非法输入返回 null | `http/ip.ts` 的 `resolveClientIp`、`normalizeIp` | S-20 |
| 6.5 解析炸弹 | JSON 嵌套深度 ≤ 8、总键数 ≤ 200（数组元素按长度计入），超限抛 `HttpInputError` | `http/request.ts` 的 `inspectJsonShape`、`parseJsonObject`、`DEFAULT_MAX_JSON_DEPTH/KEYS` | — |
| 6.5 原型污染 | 头键统一小写并丢弃 `__proto__` / `constructor` / `prototype` | `http/request.ts` 的 `FORBIDDEN_HEADER_KEYS`、`normalizeHeaders` | — |
| 5.2.6 L0 体积闸门 | 请求体按 base64 解码后以 UTF-8 实际字节计量，提供 `bodyBytes` 给业务做上限判断 | `http/request.ts` 的 `readRawBody` | — |
| 8.1 追踪 | `requestId` 默认 8 位十六进制，解析前生成；`digestBody` 钩子供业务注入前 8 位摘要 | `app-factory.ts`、`http/types.ts` 的 `RequestScopeBase` | — |
| 5.2.1 路径 | `normalizePath` 去查询串并剥前缀，`stripPathPrefix` 仅识别 `${prefix}/`，避免把 `/cloudbasex` 误判为挂载路径 | `http/request.ts` | S-4 |
| — 序列化异常 | `renderResponse` 用 try/catch 包裹 `JSON.stringify`，失败降级为固定 JSON 串，统一出口永不抛错 | `http/response.ts` | S-17 |
| — 钩子隔离 | `onCompleted` 的同步抛出与异步拒绝都被吞掉并降级到 console，不影响已生成响应 | `security/fail-safe.ts` 的 `runSideEffectDetached`（由 `app-factory.ts` 调用） | — |
| 5.2.2 / 6.2.7 常量时间比较 | 摘要比较统一走 `isEqualDigest`：先比长度直接判负，再 `timingSafeEqual`；业务代码不再持有第二份实现 | `security/crypto.ts` | S-5 |
| 6.4 / 5.2.2 密码学原语 | `sha256Hex` / `hmacSha256Hex` / `randomHex` / `createToken` / `createRequestId` / `digestPrefix` / `canonicalJson` 只依赖 `node:crypto`，不携带任何协议或密钥语义 | `security/crypto.ts` | S-1、S-15 |
| 6.5 日志字段净化 | `sanitizeText` 剔除 ASCII 控制字符（含 `\r\n`）并按上限截断，用户可控文本入日志前统一过一遍 | `security/sanitize.ts` | — |
| 5.2.6 / 5.2.7 / 6.2.6 实例滑动窗口 | `createWindowCounter` 提供「窗口内计数 + 超窗重置 + 容量上限淘汰」，IP 阶梯封禁与签名失败计数共用同一实现 | `security/window-counter.ts` | — |
| 5.2.1 认证头 | `extractBearerToken` 只做 scheme 与令牌语法解析，缺失与畸形统一返回 null，由业务映射错误码；`readUserAgent` 截断 UA，禁止参与鉴权 | `http/auth-headers.ts` | — |
| 5.1.4 方法白名单 | `assertMethodAllowed` 把「路径只接受哪些方法」收敛为一次断言，不匹配抛 `HttpInputError(405)`，由业务映射为 `METHOD_NOT_ALLOWED` | `http/method.ts` | S-17 |
| 5.4 / 6.8 状态缓存 | `createTtlCache` 统一有效期判定、stale 兜底、主动失效与容量淘汰；「记录不存在」也作为命中值缓存，避免每请求回源 | `cache/ttl-cache.ts` | — |
| 6.10 失败降级 | `runSideEffectSafely` 吞 Error、重抛非 Error；`runSideEffectDetached` 供完成钩子使用，全量降级不影响响应；日志只含标签与脱敏摘要 | `security/fail-safe.ts` | — |
| S-17 路由级守卫 | `RouteDefinition.guards`：命中路由后、管道之后、handler 之前串行执行，按端点声明鉴权方式；路由未命中时既不执行管道也不执行路由级守卫，避免为无主请求产生鉴权开销 | `core/define-function.ts`、`middleware-chain.ts` 的 `runGuards` | S-17 |
| 完成钩子请求字段 | `CompletionInput` 在 scope 与 result 之外提供 method / path 两个标量，日志钩子无需接触 request 对象即可写审计字段 | `app-factory.ts` 的 `CompletionInput`、`request-log.ts` 的 `RequestLogEntry` | — |

**说明**：清单 6.6 的 HSTS 于 2026-12-04 部署实测确认网关不注入（`GET /health` 响应中无 `strict-transport-security`），因此改由两个云函数入口在 `securityHeaders` 上静态补齐 `Strict-Transport-Security: max-age=31536000`。中间件仍不预设 HSTS，避免本地 HTTP 直连误带该头。

## 3. 未完成 / 待补强的中间件安全能力

以下能力属于 HTTP 层通用职责，但当前尚未在中间件实现。按优先级列出，供后续迭代。

### P0-1 CORS 来源白名单（清单 6.6）— 已完成

- **实现**：`http/cors.ts` 的 `resolveCorsHeaders` 做精确来源匹配；`app-factory.ts` 增加 `corsOrigins` 选项并在出口合并 CORS 头；业务用 `CLOUDBASE_CORS_ORIGINS`（逗号分隔）替换原死开关 `CLOUDBASE_ENABLE_CORS`。
- **行为**：命中白名单返回 `Access-Control-Allow-Origin: <精确来源>` 与 `Vary: Origin`；未命中、来源为 `null`/畸形、或白名单含 `*` 时均不输出 CORS 头；配置层对 `*` 与非 http/https 来源直接抛 `ConfigInvalidError`，中间件层再做一次兜底拒绝。
- **合并顺序**：`DEFAULT_SECURITY_HEADERS` → CORS → `resolveResponseHeaders`（如 `Retry-After`）；CORS 头名与 6 项安全头不冲突。
- **验收点**：白名单外无 CORS 头；白名单内返回精确来源；任何配置下不出现 `Access-Control-Allow-Origin: *`。

### P0-2 请求体体积上限（清单 5.2.6 L0）

- **现状**：`http/request.ts` 的 `readRawBody` 以 UTF-8 实际字节计量并暴露 `bodyBytes`，业务可在守卫中自行判定上限；通用体积守卫工厂随业务函数一并移除，需要时由业务在自身守卫链内实现。

### P1-2 错误响应文本兜底（清单 6.7「错误消息只返回归一后的中文提示」）

- **现状**：`HttpInputError` 文案由中间件生成且可回显给客户端，`errors.ts` 头部约束「不得包含请求体原文、令牌或环境变量取值」，但这是约定而非代码校验。
- **目标设计**：在 `app-factory.ts` 的 `normalizeError` 调用点与 `renderResponse` 之间加一层通用兜底：当业务映射失败（返回非六字段包络或抛错）时，输出固定中文提示，不回显 `error.message` 原文。注意不感知业务包络形状，只做「字符串脱敏 + 固定文案」。
- **关键约束**：中间件不解析业务错误码表；不吞掉业务正常返回的中文可执行提示；仅对「归一失败」分支生效。
- **验收**：业务 `normalizeError` 抛错时响应仍是合法 JSON 且无英文原文/令牌/环境变量值。

### P2-1 HSTS 注入位置（清单 6.6）— 已完成

- **实测**：2026-12-04 部署后 `GET /health` 与三条 `/cloudbase` 响应头均无 `strict-transport-security`，确认网关不透传该头。
- **实现**：两个云函数入口的 `defineFunction` 传入 `securityHeaders`：展开 `DEFAULT_SECURITY_HEADERS` 后追加 `Strict-Transport-Security: max-age=31536000`。HSTS 是静态头，用现有的整套头覆盖选项即可，无需扩展 `resolveResponseHeaders` 签名。
- **关键约束**：中间件不预设 HSTS；本地进程内冒烟与 HTTP 直连不带该头，只有线上入口注入。

## 4. 明确不下沉的安全能力

| 清单条款 | 归属 | 理由 |
|---|---|---|
| 6.2 签名协议（规范化串、时间窗、nonce）、会话、配对码、refresh 重用检测 | `packages/device-auth/src`（`signature.ts`、`service.ts`、`session-manager.ts`） | 依赖 `clientSecret`、动作/账号授权与业务错误码，中间件无密钥上下文；无协议语义的原语（摘要、HMAC、常量时间比较）已下沉 |
| 6.3 授权与最小权限、6.4 密钥管理 | `packages/device-auth/src`（`authorization.ts`、`crypto.ts`）与各函数 `lib/config.ts` | 需要读取数据库客户端档案与主密钥，违反中间件零 env/零 DB 约束；AES-GCM 密文格式与主密钥双槽属密钥管理策略 |
| 5.2.6 令牌桶/日配额、5.2.7 IP 两阶段与阶梯封禁、6.8 熔断 | 业务函数 `lib/` | 依赖集合状态与业务阈值，属于准入策略；实例滑动窗口的计数与容量淘汰已下沉，阈值与封禁时长仍在业务；锁定与窗口已落库，实例内存实现只保留为本地预检；熔断状态落 `cb_circuits`，只对网络与限频类上游错误生效，权限类不熔断 |
| 来源准入黑白名单（IP/网段）与开关 | 业务函数 `lib/accessControl.ts` + `routes/guards.ts` | 规则存 `cb_access_rules`，由 API Key 凭据保护的管理端点编辑，入口守卫读取并判定；网关 OPA 不提供 NoSQL 查询能力，无法在网关层实现动态名单 |
| 6.7 数据脱敏（正文/令牌/密钥不落库）、6.11 审计与隐私政策 | 业务函数与插件侧 | 涉及业务字段口径与 PIPL 合规声明 |
| 6.10 部署与运行安全、集合权限、安全组、产物校验 | 部署配置 | 非运行时代码 |

## 5. 维护约定

1. 新增中间件安全能力时，必须同步更新本节第 2 / 3 小节的状态表，并在 [`../packages/runtime/src/middleware/README.md`](../packages/runtime/src/middleware/README.md) 的「可选能力」表登记选项。
2. 任何下沉能力不得引入第三方运行时依赖；不得读取环境变量；不得反向 import 云函数代码。
3. 对应自检项（S-3 / S-4 / S-5 / S-9 / S-17 / S-20）与安全原语、脱敏、窗口计数、TTL 缓存、副作用降级的测试散布在 `__tests__/` 的 unit 与 integration 用例中（如 `signature.test.ts`、`middleware-security.test.ts`、`session.test.ts`），逐项列出通过/失败，不用汇总代替。
4. 门禁由根 `pnpm run typecheck` / `lint` / `test` / `audit` 承载，当前需本地人工执行（仓库未接入 CI）；覆盖率阈值与合并方式见 [`operations.md`](./operations.md) 的「覆盖率门禁」。
5. 本节只描述设计，不替代实施方案；条款细节以原方案与安全清单为准。
