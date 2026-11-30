# 中间件安全设计（HTTP 层通用能力）

> **依据**：`docs/plan/微信公众号 API 中转平台安全清单.md`（13 章 + 22 项自检表）、`docs/plan/微信公众号 API 中转平台实施方案.md`。
> **范围判定**：只把「所有云函数都需要、且不感知业务语义」的安全能力放进 `cloudbase/middleware`。签名、会话、授权、密钥、配额、IP 策略、熔断、幂等、Token、上传魔数、审计与隐私政策属于业务层，留在各云函数的 `lib/`，不得下沉。
> **状态口径**：已完成 = 代码已落地且可由单测/集成测试覆盖；未完成 = 清单有要求但代码尚未实现或实现未闭环；不下沉 = 清单有要求但归属业务/部署层。

---

## 1. 分层边界

| 层 | 安全职责 | 归属 |
|---|---|---|
| HTTP 中间件层 | 事件归一、头/路径/查询串净化、请求体计量与 JSON 形状限制、来源 IP 取值、请求方法校验、认证头语法解析、统一响应出口与安全响应头、守卫链、路由匹配 | `cloudbase/middleware`（本目录） |
| 安全原语层 | 摘要 / HMAC / 常量时间比较 / 随机标识 / 规范化 JSON、日志文本脱敏、实例滑动窗口计数、副作用失败降级 | `cloudbase/middleware/security` |
| 通用基础设施层 | 实例内 TTL 缓存（有效期判定、stale 兜底、主动失效、容量淘汰） | `cloudbase/middleware/cache` |
| 业务鉴权层 | 签名协议与时间窗、会话校验、授权、失败锁定、nonce、配对 | `wechat/lib/auth.ts`、`session.ts` |
| 业务准入层 | 令牌桶、日配额、幂等、IP 两阶段封禁、熔断 | `wechat/lib/guard.ts`、`ipGuard.ts`、`circuit.ts` |
| 业务转发层 | 动作表、Token 抢权、送达判定、上传魔数、错误归一 | `wechat/lib/actions.ts`、`token.ts`、`forward.ts`、`errors.ts` |
| 部署/网关层 | 单入口暴露、数据库内网、安全组、HSTS、集合权限、产物校验 | `cloudbaserc.json`、部署手册 |

**硬约束**：中间件不得反向 import 任何云函数的 `lib` 或 `types`；不得读取 `process.env`（配置由业务注入）；运行时只依赖 Node 内置模块。业务函数不得再各自实现摘要、常量时间比较、随机串、日志脱敏、窗口计数、TTL 缓存、副作用降级、Bearer 解析或方法校验——这些一律从本目录取用。

---

## 2. 已完成的中间件安全能力

| 清单条款 | 能力 | 实现位置 | 覆盖的自检项 |
|---|---|---|---|
| 6.6 响应头 | 6 项默认安全头（`Content-Type` / `nosniff` / `X-Frame-Options:DENY` / `Referrer-Policy:no-referrer` / `Cache-Control:no-store` / `CSP default-src 'none'`），所有分支经 `renderResponse` 单一出口 | `http/response.ts` 的 `DEFAULT_SECURITY_HEADERS`、`renderResponse` | S-3、S-17 |
| 6.6 / S-9 | 响应头整套覆盖能力（`securityHeaders` 选项），业务可替换但默认收紧 | `app-factory.ts` 的 `securityHeaders` | S-9 |
| 5.2.7 / S-20 | 来源 IP 只从 `requestContext` 候选字段读取，**绝不读** `X-Forwarded-For` / `X-Real-IP`；IPv4 去前导零、IPv6 小写、IPv4-mapped 折叠、非法输入返回 null | `http/ip.ts` 的 `resolveClientIp`、`normalizeIp` | S-20 |
| 6.5 解析炸弹 | JSON 嵌套深度 ≤ 8、总键数 ≤ 200（数组元素按长度计入），超限抛 `HttpInputError` | `http/request.ts` 的 `inspectJsonShape`、`parseJsonObject`、`DEFAULT_MAX_JSON_DEPTH/KEYS` | — |
| 6.5 原型污染 | 头键统一小写并丢弃 `__proto__` / `constructor` / `prototype` | `http/request.ts` 的 `FORBIDDEN_HEADER_KEYS`、`normalizeHeaders` | — |
| 5.2.6 L0 体积闸门 | 请求体按 base64 解码后以 UTF-8 实际字节计量，提供 `bodyBytes` 给业务做上限判断 | `http/request.ts` 的 `readRawBody` | — |
| 8.1 追踪 | `requestId` 默认 8 位十六进制，解析前生成；`digestBody` 钩子供业务注入前 8 位摘要 | `app-factory.ts`、`http/types.ts` 的 `RequestScopeBase` | — |
| 5.2.1 路径 | `normalizePath` 去查询串并剥前缀，`stripPathPrefix` 仅识别 `${prefix}/`，避免把 `/wechatx` 误判为挂载路径 | `http/request.ts` | S-4 |
| — 路由健壮性 | 动态段静态部分逐段转义，消除 `.`、`(` 等元字符导致的误匹配与 ReDoS 面；同 method+path 重复注册只保留首次并告警 | `router.ts` 的 `escapeRegExp`、`compileDynamicPattern` | — |
| — 序列化异常 | `renderResponse` 用 try/catch 包裹 `JSON.stringify`，失败降级为固定 JSON 串，统一出口永不抛错 | `http/response.ts` | S-17 |
| — 钩子隔离 | `onCompleted` 的同步抛出与异步拒绝都被吞掉并降级到 console，不影响已生成响应 | `app-factory.ts` 的 `runHookSafely` | — |
| 5.2.2 / 6.2.7 常量时间比较 | 摘要比较统一走 `isEqualDigest`：先比长度直接判负，再 `timingSafeEqual`；业务代码不再持有第二份实现 | `security/crypto.ts` | S-5 |
| 6.4 / 5.2.2 密码学原语 | `sha256Hex` / `hmacSha256Hex` / `randomHex` / `createToken` / `createRequestId` / `digestPrefix` / `canonicalJson` 只依赖 `node:crypto`，不携带任何协议或密钥语义 | `security/crypto.ts` | S-1、S-15 |
| 6.5 日志字段净化 | `sanitizeText` 剔除 ASCII 控制字符（含 `\r\n`）并按上限截断，用户可控文本入日志前统一过一遍 | `security/sanitize.ts` | — |
| 5.2.6 / 5.2.7 / 6.2.6 实例滑动窗口 | `createWindowCounter` 提供「窗口内计数 + 超窗重置 + 容量上限淘汰」，IP 阶梯封禁与签名失败计数共用同一实现 | `security/window-counter.ts` | — |
| 5.2.1 认证头 | `extractBearerToken` 只做 scheme 与令牌语法解析，缺失与畸形统一返回 null，由业务映射错误码；`readUserAgent` 截断 UA，禁止参与鉴权 | `http/auth-headers.ts` | — |
| 5.1.4 方法白名单 | `assertMethodAllowed` 把「路径只接受哪些方法」收敛为一次断言，不匹配抛 `HttpInputError(405)`，由业务映射为 `METHOD_NOT_ALLOWED` | `http/method.ts` | S-17 |
| 5.4 / 6.8 状态缓存 | `createTtlCache` 统一有效期判定、stale 兜底、主动失效与容量淘汰；「记录不存在」也作为命中值缓存，避免每请求回源 | `cache/ttl-cache.ts` | — |
| 6.10 失败降级 | `runSideEffectSafely` 吞 Error、重抛非 Error；`runSideEffectDetached` 供完成钩子使用，全量降级不影响响应；日志只含标签与脱敏摘要 | `security/fail-safe.ts` | — |

**说明**：清单 6.6 的 HSTS 由网关层开启（`Strict-Transport-Security: max-age=31536000`），T-38 负责实测云函数响应头能否原样到达客户端。中间件不预设 HSTS，避免与网关重复设置；实测通过后在网关侧配置。

---

## 3. 未完成 / 待补强的中间件安全能力

以下能力属于 HTTP 层通用职责，但当前尚未在中间件实现。按优先级列出，供后续迭代。

### P0-1 CORS 来源白名单（清单 6.6）— 已完成

- **实现**：`http/cors.ts` 的 `resolveCorsHeaders` 做精确来源匹配；`app-factory.ts` 增加 `corsOrigins` 选项并在出口合并 CORS 头；业务用 `CLOUDBASE_CORS_ORIGINS`（逗号分隔）替换原死开关 `CLOUDBASE_ENABLE_CORS`。
- **行为**：命中白名单返回 `Access-Control-Allow-Origin: <精确来源>` 与 `Vary: Origin`；未命中、来源为 `null`/畸形、或白名单含 `*` 时均不输出 CORS 头；配置层对 `*` 与非 http/https 来源直接抛 `ConfigInvalidError`，中间件层再做一次兜底拒绝。
- **合并顺序**：`DEFAULT_SECURITY_HEADERS` → CORS → `resolveResponseHeaders`（如 `Retry-After`）；CORS 头名与 6 项安全头不冲突。
- **验收点**：白名单外无 CORS 头；白名单内返回精确来源；任何配置下不出现 `Access-Control-Allow-Origin: *`。

### P0-2 请求体体积双判（清单 5.2.6 L0）— 已完成

- **实现**：`http/body-guard.ts` 的 `createBodySizeGuard<TScope>(maxBytes)` 返回标准守卫，业务在 `wechat/index.ts` 守卫链首位注册，上限取 `CLOUDBASE_MAX_BODY_BYTES`。
- **行为**：先读 `Content-Length`，数值超限直接拒绝；再以解码后的 `request.bodyBytes` 复核。声明头缺失或非法时只依赖实际字节数，不单独拒绝。
- **错误语义**：两类超限均抛 `HttpInputError(msg, 413)`；业务 `toProxyError` 按 `status === 413` 映射为 `PAYLOAD_TOO_LARGE`，其余输入错误仍为 400。
- **验收点**：声明头超限、实际体超限均被拦截；头缺失但实际体超限仍被拦截；恰好等于上限放行；守卫在任何 JSON 解析之前执行。

### P1-2 错误响应文本兜底（清单 6.7「错误消息只返回归一后的中文提示」）

- **现状**：`HttpInputError` 文案由中间件生成且可回显给客户端，`errors.ts` 头部约束「不得包含请求体原文、令牌或环境变量取值」，但这是约定而非代码校验。
- **目标设计**：在 `app-factory.ts` 的 `normalizeError` 调用点与 `renderResponse` 之间加一层通用兜底：当业务映射失败（返回非六字段包络或抛错）时，输出固定中文提示，不回显 `error.message` 原文。注意不感知业务包络形状，只做「字符串脱敏 + 固定文案」。
- **关键约束**：中间件不解析业务错误码表；不吞掉业务正常返回的中文可执行提示；仅对「归一失败」分支生效。
- **验收**：业务 `normalizeError` 抛错时响应仍是合法 JSON 且无英文原文/令牌/环境变量值。

### P2-1 响应头扩展钩子（清单 6.6 HSTS 待实测）

- **现状**：`resolveResponseHeaders` 已支持按分发结果附加头（当前只用于 `Retry-After`），但签名是 `(result, scope)`，不接收 request。
- **目标设计**：若 T-38 确认网关透传云函数头，可扩展为接收 request/scope，让业务按请求维度注入 HSTS 等头；若网关丢弃，则一律在网关配置，中间件不改。
- **关键约束**：优先级取决于网关实测结论，未实测前不得在代码中预设 HSTS。

---

## 4. 明确不下沉的安全能力

| 清单条款 | 归属 | 理由 |
|---|---|---|
| 6.2 签名协议（规范化串、时间窗、nonce）、会话、配对码、refresh 重用检测 | `wechat/lib/auth.ts`、`session.ts`、`crypto.ts` | 依赖 `clientSecret`、动作/账号授权与业务错误码，中间件无密钥上下文；无协议语义的原语（摘要、HMAC、常量时间比较）已下沉 |
| 6.3 授权与最小权限、6.4 密钥管理 | `wechat/lib/auth.ts`、`crypto.ts`、`config.ts` | 需要读取数据库客户端档案与主密钥，违反中间件零 env/零 DB 约束；AES-GCM 密文格式与主密钥双槽属密钥管理策略 |
| 5.2.6 令牌桶/日配额、5.2.7 IP 两阶段与阶梯封禁、6.8 熔断 | `wechat/lib/guard.ts`、`ipGuard.ts`、`circuit.ts` | 依赖集合状态与业务阈值，属于准入策略；实例滑动窗口的计数与容量淘汰已下沉，阈值、封禁时长与名单读写仍在业务 |
| 5.3 动作表白名单、Token 抢权、送达判定、上传魔数 | `wechat/lib/actions.ts`、`token.ts`、`forward.ts` | 与微信接口契约强绑定 |
| 6.7 数据脱敏（正文/令牌/密钥不落库）、6.11 审计与隐私政策 | `wechat/lib/logger.ts`、插件侧 | 涉及业务字段口径与 PIPL 合规声明 |
| 6.10 部署与运行安全、集合权限、安全组、产物校验 | 部署配置 | 非运行时代码 |

---

## 5. 维护约定

1. 新增中间件安全能力时，必须同步更新本文件第 2 / 3 节状态表，并在 `README.md` 的「可选能力」表登记选项。
2. 任何下沉能力不得引入第三方运行时依赖；不得读取环境变量；不得反向 import 云函数代码。
3. 对应自检项（S-3 / S-4 / S-5 / S-9 / S-17 / S-20）与安全原语、脱敏、窗口计数、TTL 缓存、副作用降级的测试放在 `__tests__/cloudbase/unit/envelope.test.ts` 与 `middleware-security.test.ts`，逐项列出通过/失败，不用汇总代替。
4. CI 门禁由根 `pnpm run verify`（typecheck + lint + test + `pnpm audit`）与云函数 `pnpm run audit` 承载。`pnpm run test:coverage` 依次运行 unit（`vitest.config.mts` + `--coverage`，SDK 桩）与 integration（`vitest.integration.config.mts` + `--coverage`，真实 SDK）两份 v8 覆盖率，再由 `scripts/merge-coverage.mjs` 按键合并后统一判定：行 ≥68%、分支 ≥58%、`index.ts` 分支 ≥27%。这组阈值基于 2026-11-30 实测（总计 70.45% / 60.26% / 29.22%）设定，略低于实测值以留出波动余量，用于回归约束；安全清单 13.4 的原始目标（85% / 75% / 100%）仍作为长期提升方向，当前测试结构不可达，不设为此刻的失败门禁。集成部分需 `CLOUDBASE_TEST_ENV_ID` 与管理员凭据；未配置时脚本会在合并阶段失败，属预期。
5. 本文件只描述设计，不替代实施方案；条款细节以原方案与安全清单为准。
