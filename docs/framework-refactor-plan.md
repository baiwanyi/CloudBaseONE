# 云函数开发框架重构方案（cloudbase → 可复用框架）

> **归档说明**：本文是重构期的决策与执行记录，保留当时的事实描述。文中提及的 `wechat` 云函数及其
> 代理链路、动作表、动作数量快照已在后续版本整体移除，不再代表当前代码结构。

编制日期：2026-12-03
状态：批次 16 已执行（阶段 0 + 1 + 2 + 3-A…3-K，见第 16 节）；决策 2 已由 POC 判定（不采用 tcb-ff）
范围：本目录（`cloudbase/`）与 `E:\Git\Projects\webianone` 的 `cloudbase/`、`cli/` 现状对比分析

---

## 1. 背景与目标

### 1.1 现状定位

`cloudbase/` 目前是**项目工程**：为 VSCode 插件提供云端统一中转（固定出口 IP、access_token 云端持有、AppSecret 只存云端密文），对外形态为 12 个平台端点 + 57 个业务动作。

它的共享层已经相当成熟，但所有能力都与"本项目的三个函数"绑定，无法直接复用到其他云函数项目。

### 1.2 目标

把 `cloudbase/` 重构为**可复用的云函数开发框架**，使开发者只需：

1. 在 `cloudfunctions/` 下新建函数目录；
2. 写 `function.config.ts` 声明配置；
3. 写 `index.ts` 声明路由。

**不再需要处理**：中间件接线、事件形状适配、响应包络组装、错误归一、`server.ts`/`scf_bootstrap`、打包、产物自检、环境变量白名单登记、上传与路由配置。

### 1.3 非目标（写入 README 防止边界蔓延）

见第 4 节。

---

## 2. 现状分析

### 2.1 可复用资产（不要重写）

| 资产 | 位置 | 价值 |
|---|---|---|
| 入口工厂 `createHttpFunction`（12 个注入项） | `middleware/app-factory.ts:32-57,106-180` | 请求标识先建、作用域兜底、守卫串行、错误归一二次兜底、副作用降级 |
| 安全响应头（6 项）+ 唯一序列化点 | `middleware/http/response.ts:13-20,63-83` | 序列化失败仍有兜底包络（`36-56`） |
| CORS 精确白名单（禁 `*`，带 `Vary: Origin`） | `middleware/http/cors.ts` | fail-closed |
| 请求体三重限制（字节/深度/键数） | `middleware/http/body-guard.ts`、`http/json.ts` | 413 + 形状校验 |
| 事件归一化（头小写化、过滤 `__proto__`、base64 解码、路径剥前缀） | `middleware/http/request.ts:12,57,102` | 平台差异收敛在一处 |
| 六字段包络 + 错误归一器 | `shared/envelope.ts`、`shared/error-normalizer.ts` | 保证"任何异常都落到包络" |
| 结构化请求日志 | `shared/request-log.ts:22` | 固定 5 字段，不落库 |
| 密码学原语（sha256/hmac/常量时间比较/randomHex/canonicalJson） | `middleware/security/crypto.ts` | 签名与幂等的基础 |
| TTL 缓存 + LRU | `middleware/cache/ttl-cache.ts` | stale 兜底 |
| 有界表 + 滑动窗口计数 | `middleware/bounded-table.ts`、`security/window-counter.ts` | 限流原语，上限 10000 防泄漏 |
| 设备鉴权域（配对/会话轮换/验签/授权/失败锁定） | `middleware/device/*` | 逻辑通用，仅表名与文案耦合 |
| 构建脚本：esbuild 单文件 + 依赖闭包 + env banner | `scripts/build/build-functions.mjs` | Node 22+ 不能云端装依赖，方案正确 |
| 产物自检（结构白名单 / 依赖自洽 / 配置展开 / Web 入口语法 / 临时目录加载探针 / 体积记账） | `scripts/build/verify-bundle.mjs:20-22,47-65,68-75` | 探针在临时目录执行，避免被父级 `node_modules` 兜住而假阳性 |
| 部署编排（CLI 子进程 + 路由幂等 add/edit） | `scripts/deploy/deploy-functions.mjs` | 已验证可用 |
| 模板注册表 + 脚手架 | `scripts/template/template.mjs`、`cloudbaseone-skill/` | 注册表驱动生成 |
| 规范门禁 9 条 | `scripts/gate/check-standards.mjs` | 分层边界可自动校验 |

### 2.2 阻塞框架化的耦合点

| # | 问题 | 证据 | 影响 |
|---|---|---|---|
| 1 | 入口形态不统一、路由手写 | `cloudfunctions/cloudbase/index.ts:24-53` 绕过 `createHttpFunction` 手写路径判定与 404；`cloudfunctions/wechat/index.ts:34-40` 手写 `hasCredentialHeader`、`:43-68` 手写 `dispatch` 路径分支 | 无法提供声明式路由 |
| 2 | 新增函数必改 2 处框架外文件，脚手架另有改写耦合 | 必改：`scripts/build/build-functions.mjs:74-90` `functionEnvAllowList`、`tsconfig.json` include；耦合：`scripts/template/template.mjs:159-216` 需按目录深度重写相对 import | "只专注 cloudfunctions/" 无法成立 |
| 3 | 三份同构 `server.ts` + 两套响应工具 | `wechat/server.ts:8-11` ≡ `health/server.ts:7-10` ≡ `cloudbase/server.ts:8-11`；`health/lib/response.ts:28` 与 `cloudbase/lib/response.ts:29` | 重复样板 |
| 4 | 入口内残留适配与日志组装 | `wechat/index.ts:71-85` 手填 11 字段作用域、`:88-90` `dispatchRequest` 摊平、`:127-149` 手写 18 字段日志对象 | 每个函数都要重抄一遍 |
| 5 | 宿主耦合 | `scripts/build/prepare-env.mjs:22-38,127-135` 解析 VSCode `settings.json` 的 `zhai.cloudbase.envId` | 换项目即失效 |
| 6 | 业务下沉共享层 | `middleware/device/constants.ts:9-13` 硬编码 `wx_*` 表名、`:17` 默认动作 `cloudbase.*`；`shared/config-probe.ts:57-69` 认 `CLOUDBASE_MASTER_KEY`；`shared/action-manifest.ts:8` 写死 57 | 框架带业务味 |
| 7 | 运行时参数硬编码 | `scripts/build/build-functions.mjs:50-67`（timeout 60 / memory 1024 / Nodejs24.11）；`middleware/http/server.ts:13,16,126`（8 MiB / 9000 / 30s） | 消费方无法按函数覆写 |
| 8 | 身份信息入库 | `cloudbaserc.json:2` envId、`:4` region | 泄露 + 换环境需改代码 |
| 9 | 覆盖率只统计业务 | `vitest.config.mts:33`、`vitest.integration.config.mts:36` 仅含 `cloudfunctions/wechat/**` | 共享层无回归门禁，框架化后不可交付 |
| 10 | 文档漂移 | `docs/middleware-security.md:59` 引用不存在的 `http/body-admission.ts`；`:81` 引用 `wechat/lib/authentication.ts`、`session.ts` | 维护成本 |
| 11 | 中间件缺口 | 无超时、幂等、限流、CSRF 中间件（`docs/middleware-security.md:83-84` 明确"不下沉"） | 每个函数自行实现 |
| 12 | 部署只更新 `$LATEST`，无不可变版本与回退锚点 | `scripts/deploy/deploy-functions.mjs:183` 仅 `fn deploy`；全仓无 `fn publish` / `fn config-route` | 线上出问题只能重跑旧产物，无版本级回滚 |
| 13 | `sdk/` 40 个 ts 文件中，生产代码只用到 `core/` 与 `modules/database/` | `sdk/index.ts:6-8` 自述"未接线且无测试覆盖，不要按在用代码对待"；`auth` / `storage` / `pg` / `ai` / `model` / `cloudrun` / `functions` 全部未接线 | 框架包边界不清，未接线代码会被带进复用单元 |
| 14 | 网关路由路径硬编码为 `/${函数名}` | `scripts/deploy/deploy-functions.mjs:180,188` `const routePath = \`/${name}\`` | 无法按业务路径（如 `/api/wechat`）发布，也无法让多函数共享前缀 |

---

## 3. 开源框架对标（GitHub 实证）

星数与许可于 2026-12-03 经 GitHub API（`search_repositories`，`minimal_output=false`）直读核实，随时间变化；下文只引用已核实数值。

| 框架 | 许可/规模 | 借鉴点 | 不照搬 |
|---|---|---|---|
| **Tencent/cloudbase-framework** | Apache-2.0 | **微内核 + 插件化**：内核只做配置解析、生命周期管理、描述文件合并与部署；能力（website/node/function）都是可组合的 npm 插件 | 定位过重（应用部署编排）；只取分层思想 |
| **middyjs/middy** | MIT，3,907★ | **洋葱中间件引擎**：极小 core，`before/after/onError/finally`，中间件可复用可排序，不侵入 handler | 不引 AWS 事件模型与 `@middy/*` |
| **aws-powertools/powertools-lambda-typescript** | MIT-0，1,797★ | Logger（结构化 + **字段脱敏**）、Metrics、**Idempotency**（键 + 存储 + 过期）、参数解析；模块可独立引入 | 不引 X-Ray/Jaeger 语义 |
| **honojs/hono** | MIT，33,259★ | 单份代码多运行时：`adapter/` 隔离宿主；`hono/tiny` < 14kB；`app.get(path, mw[], handler)` 类型推导 | 不替换请求模型（事件形状是 CloudBase 专有） |
| **unjs/nitro** | MIT | **preset 机制**：同代码按目标产出不同形态；`nitro-dev` 与生产 preset 分离 | 不做文件路由（会破坏"目录即函数"） |
| **@cloudbase/functions-framework（官方，CLI 名 `tcb-ff`）** | 官方 | 函数容器 + **本地多函数网关**；参数覆盖 watch/port/cors/auth/concurrency/timeout/captureStack/logHeaderBody；`--loadAllFunctions --functionsRoot` | 它只做容器，不做路由/包络/校验/部署编排 |

### 3.1 官方 `tcb-ff` 关键事实（已核实）

- 云端用法：`scf_bootstrap` 内 `node node_modules/@cloudbase/functions-framework/bin/tcb-ff.js --port=9000 --logDirname=/tmp/logs --interceptOutput=false --extendedContextKey=X-Cloudbase-Context`，固定监听 **9000**。
- 本地用法：`tcb-ff -w --port=3000 --enableCors=true --allowedOrigins=*.example.com`；多函数 `--loadAllFunctions=true --functionsRoot=./cloudfunctions`。
- 参数与环境变量同名可注入：`PORT` / `ENABLE_CORS` / `ALLOWED_ORIGINS` / `TIMEOUT` / `CONCURRENCY_LIMIT` / `CAPTURE_STACK` / `MAX_LOG_FILES` 等。
- `--signatureType` **目前仅支持 `event`**；入口由 `--target`（默认 `main`）+ `--source`（默认 `index.js`）定位。
- 本地 HTTP 信息在 `context.httpContext`（`url` / `httpMethod`）；返回值必须是 `{ statusCode, headers, body }`，`body` 为字符串。
- 文档质量一般：HTTP 快速开始页 POST 示例中 `body` 变量未定义，照抄会 `ReferenceError` → 必须实测，不可照抄。

### 3.2 结论

框架 = `cloudbase-framework` 的分层 + `middy` 的洋葱中间件 + `powertools` 的日志/幂等 + `hono` 的声明式路由 + `nitro` 的 preset + 官方 `tcb-ff` 的容器。

---

## 4. 目标能力边界

### 4.1 做

1. **函数发现与配置即代码**：`cloudfunctions/<name>/` 下同时存在 `index.ts` 与 `function.config.ts` 即为一个函数；配置写在函数目录内，构建部署无需总表登记。
2. **统一入口与声明式路由**：`http` / `event` / `timer` 三类触发同一入口，按事件形态判定；路由表支持静态路径、`:param` 动态段、路径前缀、方法白名单。
3. **中间件内核 + 内置中间件集**：洋葱模型，`use` 支持全局/前缀/单路由三级。
4. **统一契约**：包络、错误码注册表、结构化日志、`requestId` 全链路贯穿。
5. **本地开发体验**：`cbf dev` 一命令起全部函数（内部调 `tcb-ff`），打印路由表，支持 `--only` / `-w` / `--cors`。
6. **构建与部署编排**：`cbf build` / `cbf verify` / `cbf deploy`，产物自包含、自检、部署幂等、`--dry-run`。
7. **脚手架与门禁**：`cbf init` / `cbf function add`；`cbf check` 分层与契约门禁（命令全集见 §12.7）。
8. **测试基座**：`@cbf/testing` 提供事件构造器、`invoke(main, event)`、契约断言。
9. **类型契约产出**：`cbf types` 由路由表与 schema 生成前端可消费的 `d.ts` + 端点清单 JSON。

### 4.2 不做

| 不做 | 理由 |
|---|---|
| IaC：不管理数据库、存储、域名、证书、网关全生命周期 | 只做"函数 + 路由 + 环境变量"，其余交给 `tcb` CLI 与控制台 |
| 业务鉴权模型（RBAC/设备配对/会话策略） | 只提供 `auth` 中间件原语与钩子 `verify(ctx) → principal \| null`，策略在业务包 |
| 多语言（Python/Java/Go） | 仅 Node 20/22/24 + TS/JS，声明为硬边界 |
| 可观测后端 | 只产出结构化日志 + 指标事件，接入 SLS/Prometheus 由消费方决定 |
| 在线依赖安装 | Node 22+ 平台不支持，`installDependency` 固定 `false`，依赖随包 |
| 运行时兼容垫片 | 迁移采用"分批一次性替换 + 删除旧入口"，不引入 `if (legacy)` 分支 |
| 文件系统路由 | 会破坏"一个目录 = 一个部署单元"的约定 |
| 封装 CloudBase SDK 全量能力 | 只提供 `@cbf/cloudbase-sdk` 可选包（core + database），其余按需新增并补测试（见决策 5） |
| 环境编排（多 envId 批量切换、跨环境数据同步） | 只做单次部署的目标环境校验与二次确认，不做环境间编排 |

---

## 5. 目标架构

### 5.1 包结构

```
cloudbase-framework/                 # 独立仓库（可先在 zhai-press 内做 monorepo）
├── packages/
│   ├── runtime/                     # @cbf/runtime —— 零第三方运行时依赖
│   │   ├── src/core/                #   defineFunction / createApp / 洋葱中间件 / 生命周期
│   │   ├── src/http/                #   事件归一、响应渲染、安全头、CORS、body 三限
│   │   ├── src/middleware/          #   requestId/log/cors/body/method/auth/rateLimit/timeout/idempotency
│   │   ├── src/contract/            #   包络、错误码、日志字段、脱敏器
│   │   └── src/adapters/            #   cloudbase-http / cloudbase-event / timer
│   ├── cli/                         # @cbf/cli —— 消费方 devDependency
│   │   └── src/cmd/                 #   init / g / dev / build / verify / deploy / check / types
│   ├── testing/                     # @cbf/testing
│   └── presets/                     # node24-http / node24-event 产物预设（P2）
├── templates/                       # http / event / timer / proxy / cron 五类模板
├── docs/
└── examples/
```

### 5.2 消费方（开发者只碰 `cloudfunctions/`）

```
my-app/
├── cloudfunctions/
│   ├── wechat/
│   │   ├── function.config.ts        # name/timeout/memory/triggers/envKeys
│   │   ├── index.ts                  # export const main = defineFunction({ routes })
│   │   ├── routes/                   # 业务路由
│   │   └── lib/                      # 业务实现 + config.ts（唯一读 env）
│   └── health/
├── cbf.config.ts                     # 项目级配置：envId 白名单、preset、部署策略
├── .env / .env.test / .env.prod      # 按 CBF_ENV 读取（不入库）
└── package.json                      # dep: @cbf/runtime；devDep: @cbf/cli
```

### 5.3 开发者视角代码

```ts
// cloudfunctions/health/index.ts
import { defineFunction, get, json } from '@cbf/runtime'
import { getPlatformConfig } from './lib/config'

// 必须具名导出 main，不能用 export default
export const main = defineFunction({
    routes: [
        get('/health', async (ctx) =>
            json({ serverTime: Date.now(), ready: getPlatformConfig().ready })),
    ],
})
```

> **入口导出硬约束**：必须 `export const main`。平台 handler 为 `index.main`，`tcb-ff` 的 `--target` 默认也是 `main`；esbuild 产出 CJS 后 `export default` 会落到 `exports.default`，线上取不到函数，表现为"函数存在但调用返回 undefined"。此项须由 `cbf check` 与构建期探针双重校验。

```ts
// cloudfunctions/wechat/function.config.ts
import { defineFunctionConfig } from '@cbf/cli/config'

export default defineFunctionConfig({
    name: 'wechat',
    timeout: 60,
    memorySize: 1024,
    runtime: 'Nodejs24.11',
    triggers: [{ type: 'http', path: '/api/wechat' }],
    envKeys: ['CLOUDBASE_ENV_ID', 'CLOUDBASE_APIKEY', 'WX_APPID', 'WX_SECRET'],
})
```

上述两点直接消灭：手写路由、手写 404/405、`functionEnvAllowList`、`tsconfig` include 手工登记、三份 `server.ts`。

### 5.4 请求生命周期（固定顺序，不可插队）

```
平台事件
 → adapter 识别形态（http / timer / sdk）
 → requestId + startedAt
 → 全局中间件（timeout → log → securityHeaders → cors → rateLimit → bodyGuard → methodGuard）
 → 路由匹配（静态 Map O(1) + 动态参数预编译正则）
 → 路由级中间件（auth → validate → idempotency）
 → handler
 → 错误归一（业务码注册表 → 未识别 → INTERNAL_ERROR；脱敏、不带堆栈）
 → onCompleted（日志/指标，异常吞掉）
 → 响应渲染（安全头 + CORS 合并 + 序列化，失败有兜底包络）
```

顺序约束：`timeout` 必须最外层（否则无法约束内层耗时）；`rateLimit` 先于 `bodyGuard`（被限流请求不应解析请求体）；CORS 头必须由统一出口合并（沿用现有 `collectResponseHeaders` 的做法），保证错误分支同样带上，不能只在成功路径设置。

### 5.5 本地开发链路

1. `cbf dev` 先加载 `.env.<CBF_ENV>` 注入 `process.env`，再 spawn `tcb-ff`（`tcb-ff` 自身不读 `.env`）。
2. 默认端口 3000，被占用时自动 +1 并打印实际端口；`--only <fn>` 只加载单个函数，`-w` 透传热重启。
3. 多函数模式下的路径映射规则官方文档未明确，**须 POC 确认**（是否 `/<函数名>/<path>`）；`cbf dev` 负责启动时把实际规则打印出来，避免开发者猜。
4. 本地跨函数调用由 `cbf dev` 接管为进程内直调（`--loadAllFunctions` 已把全部函数加载进同一进程），不经 HTTP、不经鉴权；生产侧同一 API 走 SDK `callFunction`。
5. 启动失败直接回显 `tcb-ff` 原始错误（不包装），否则容器层问题会被误判为业务问题。

### 5.6 跨函数调用约定

- 禁止 `import` 其他函数目录（现有 `scripts/gate/check-standards.mjs` 已强制函数间隔离）。
- 统一经 `invokeFunction({ name, path, payload, idempotent? })`：统一超时（默认 10s）、仅 `idempotent: true` 时重试、错误归一为同一包络。框架层不引入业务概念（如 `action`），业务语义由 `path` + `payload` 承载。
- 被调函数的入参形状由调用方显式校验，**不共享业务类型**（业务类型留在各自 `types.ts`），避免函数间契约漂移。

---

## 6. 需完善的功能清单

| 优先级 | 功能 | 现状 | 目标 |
|---|---|---|---|
| P0 | 函数发现（`index.ts` + `function.config.ts`） | 无，靠 `functionEnvAllowList` 手工登记 | 递归扫描 + name 规范校验 + 重名报错 |
| P0 | `defineFunction` 统一入口（三形态自动分流） | `createHttpFunction` 仅 HTTP | adapter 判定，事件/SDK/定时器归一 |
| P0 | 声明式路由（静态 + `:param`，前缀、方法白名单、重复注册告警） | 手写 `if/else` | 路由表 + 404/405 自动生成 |
| P0 | 中间件洋葱内核（`use` 三级） | `runGuards` 仅串行前置 | 完整 `before/after/onError/finally` |
| P0 | 错误码注册表（中文文案，禁堆栈/上游 errmsg） | 各函数自建错误类型 | 注册表 + 归一映射 |
| P0 | 配置即代码 + envKeys 自描述 | 白名单 + `{{env.*}}` 双轨 | 单一来源，构建期 banner 注入，`cloudbaserc.json` 转为产物 |
| P0 | 网关路由路径可配（`triggers[].path` → `fn deploy --path`） | 硬编码 `/${函数名}`（`scripts/deploy/deploy-functions.mjs:180`） | 支持 `/api/wechat` 等业务路径与多函数共享前缀 |
| P0 | `cbf dev` 多函数网关 + 路由打印（容器优先 `tcb-ff`，见决策 2） | 每函数自写 `server.ts`，端口写死 | 一命令起全部，`--only`/`-w`/`--cors`；POC 不通过则回落自研容器 |
| P0 | `cbf build`/`verify`/`deploy` 抽为 CLI | mjs 脚本可用但硬编码 | 参数化（envId/region 来自 `.env`）、`--dry-run`、幂等部署 |
| P0 | 脚本命令统一规范（单一 bin、命名、参数、输出、退出码、scripts 映射） | 散装 5 组 `.mjs`，命名与参数各自为政 | 按 §12.7 统一；`cbf check` 增加一致性规则 |
| P0 | 移除宿主耦合 | `prepare-env.mjs` 读 VSCode settings | 只读 `.env`/环境变量；VSCode 侧改为写 `.env` |
| P0 | 移除业务下沉 | `device/`、`config-probe`、`action-manifest` 混在共享层 | 迁到业务包；共享层只留通用 probe 接口 |
| P1 | `idempotency` 中间件（`Idempotency-Key` + 存储适配器 + TTL + 并发锁） | 业务侧零散实现 | 框架内置，默认关闭，按路由开启 |
| P1 | `rateLimit` 中间件（实例内分级 + 可插拔分布式后端） | 只有计数原语 | 全局/路径/主体三级配额 + 成本级日配额（L4）+ 429 + `Retry-After` |
| P1 | `timeout` 中间件（AbortSignal 传递，分级预算） | 仅 socket 30s | 路由级预算 + `TIMEOUT` 错误码 |
| P1 | 输入校验（内置轻量 schema，6 类规则） | 只校验 JSON 形状 | 路由级 `input` 声明 + 中文错误 |
| P1 | 日志脱敏器 + 指标事件 | 靠约定"禁写密钥" | 强制 redact 黑名单 |
| P1 | `@cbf/testing` + 覆盖率扩到 runtime | 仅统计 `wechat` | runtime ≥85%，cli ≥70% |
| P1 | `cbf check` 门禁迁移（去业务硬编码） | 9 条含项目专属 | 通用规则集（清单见 `check-standards.mjs` 的 `RULES`，已含 scripts 入口与 CLI 边界）+ 消费方扩展点 |
| P1 | 版本发布与回退（`cbf release` → `fn publish`；`cbf deploy --canary N` → `fn config-route`；`cbf rollback <fn> <ver>`） | 无，部署只更新 `$LATEST`，没有不可变版本 | 每次部署生成可回退版本，支持按比例灰度与秒级回退 |
| P1 | 部署后冒烟（`cbf smoke`）与产物归档（sha256 + 版本号） | 无 | 部署即验证，失败可定位到具体产物 |
| P2 | `cbf types` 端点到 `d.ts`/JSON | 无 | 前后端契约单一来源 |
| P2 | preset 机制 | 单一产物形态 | nitro 式 preset |
| P2 | 文档修复 | `docs/middleware-security.md:59,81` 引用已不存在的文件/模块名 | 与代码同步 |

---

## 7. 安全要求

### 7.1 框架强制项（默认安全，不可关闭）

| 项 | 验收判据 |
|---|---|
| 安全响应头 | 每响应含 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Cache-Control: no-store`、`Content-Security-Policy: default-src 'none'`；**HSTS 不在框架层设置**，遵循 `docs/middleware-security.md:44,75` 的既有结论（T-38 实测网关是否透传前不得预设），`cbf check` 只输出"网关 HSTS 未验证"提示项 |
| CORS | 精确来源白名单；任何配置下**不得**出现 `Access-Control-Allow-Origin: *`；未命中不回显；带 `Vary: Origin` |
| 错误脱敏 | 生产强制 `captureStack=false`；响应不含堆栈、上游 `errmsg`、envId、密钥；未识别异常统一 `INTERNAL_ERROR` + 中文文案 |
| 请求体三限 | 字节上限（Content-Length 预检 + 实际复核 → 413）、JSON 深度、键数量（现 8/200，可配） |
| 头处理 | 键小写化并过滤 `__proto__` / `constructor` / `prototype`；不采信 `X-Forwarded-For`，只读平台 `requestContext` |
| 敏感比较 | 签名/凭据一律常量时间比较（`timingSafeEqual`） |
| 日志脱敏 | 黑名单字段强制 `[REDACTED]`（authorization / cookie / set-cookie / token / secret / password / credential / signature）；`--logHeaderBody` 框架层默认关闭 |
| 密钥入包 | 只经构建期 `process.env` banner 注入；`.env`、`cloudbaserc.json`、`dist/` 全部 gitignore；`verify` 检查无 `{{env.` 残留、无 secret 模式 |
| 依赖供应链 | lockfile 提交、`pnpm audit` 入门禁、依赖白名单、产物 sha256 记录 |
| 幂等与重放 | 签名请求窗口 + nonce 去重（`device/` 已有）；写类路由建议 `Idempotency-Key` |

### 7.2 业务侧职责（框架只给钩子）

数据库参数化查询（禁字符串拼接）、DTO 白名单出参、对象归属权校验（IDOR）、隐私最小必要、敏感字段加密存储、分布式限流后端。

### 7.3 限流分级

| 层级 | 作用域 | 手段 | 超限行为 |
|---|---|---|---|
| L1 实例内 | 全函数 | 滑动窗口（进程内存，有界表防泄漏） | 429 + `Retry-After` |
| L2 路径级 | 单路由 | 独立配额（如登录 5/min） | 429 |
| L3 主体级 | 设备/IP/用户 | 计数 + 失败锁定（指数退避） | 429 / 423 |
| L4 成本级 | 高成本动作 | 日配额 + 预警（指标事件） | 403 + 告警 |
| L5 分布式（P1） | 跨实例 | 可插拔后端（数据库 CAS） | 429 |

必须诚实标注：L1–L4 精度受实例数影响，多实例下实际放行量约为 `配额 × 实例数`；需要可证明的严格配额时必须启用 L5 或把计数落库。

---

## 8. 性能要求

| 指标 | 预算（阶段 0 实测后固化） | 手段 |
|---|---|---|
| 单函数包体积 | runtime 贡献 ≤ 30 KB gzip；总包 ≤ 基线 ×110% | 零依赖内核、按函数 tree-shake、大依赖 external |
| 冷启动 P95 | ≤ 基线 ×110% | **模块顶层零副作用**（不连库、不起服务、不读 env）；重依赖懒加载；SDK external |
| 热路径 P95 | ≤ 基线 ×105% | 静态路由 `Map` O(1)、动态路由正则预编译、避免每请求 new 对象、避免重复 `JSON.stringify` |
| 内存 | ≤ 基线 ×105% | 缓存 LRU + 上限（`DEFAULT_MAX_ENTRIES=10000`）、日志批量 |
| 超时 | 路由级预算（默认 10s，可声明），总不超函数 60s | `AbortSignal` 逐层传递，超时归 `TIMEOUT` |
| 并发 | 实例内并发上限可声明，超限快速 429 而非排队 | 滑动窗口 + 快速失败 |
| 构建 | 10 函数全量 ≤ 60s | esbuild 并行、依赖闭包缓存 |

禁止项：路由匹配线性扫描；每请求重建中间件数组；中间件内同步 `fs` 读；把 `@cloudbase/js-sdk` 打进 bundle（保持 external + 依赖闭包）。

---

## 9. 复用方式

### 9.1 三档接入

| 档位 | 组成 | 适用 |
|---|---|---|
| L0 运行时 | `@cbf/runtime` | 已有自己的构建/部署，只要路由 + 中间件 + 包络 |
| L1 运行时 + 工具链 | `+ @cbf/cli` | 主流用法：`dev/build/verify/deploy` 全包 |
| L2 全家桶 | `+ @cbf/testing` + 模板 + `cbf check` | 团队标准化、多项目统一 |

### 9.2 分发与引用（由近到远）

1. **同仓 pnpm workspace**（起步）：根 `pnpm-workspace.yaml` 加 `packages/*`，消费方 `"@cbf/runtime": "workspace:*"`。
2. **独立框架仓 + `link:`**（中期）：`"@cbf/runtime": "link:../cloudbase-framework/packages/runtime"`。
3. **私有 npm / Git 依赖**（稳定）：语义化版本 `@cbf/runtime@^1`，或 `github:org/cloudbase-framework#v1.2.0`。
4. **离线 tarball**：`pnpm pack` 产物随项目分发，适合内网。
5. **脚手架**：`pnpm dlx @cbf/cli init my-app` 生成消费方骨架（`.env.example`、`function.config.ts`、CI 模板）。

### 9.3 迁移策略：绞杀者，零兼容垫片

按函数分批：`health`（最简，验证内核）→ `cloudbase`（验证多路由 + 鉴权钩子）→ `wechat`（验证复杂业务与动作表）。

**每批合并后删除旧入口**，不留 `createHttpFunction` 兼容层。共享层的物理迁移在阶段 1 一次完成（`middleware/`、`shared/` → `packages/runtime`，同时改三个函数的 import 路径，不留 re-export 转发）；后续批次只替换业务入口，不再移动共享层。

---

## 10. 落地计划

| 阶段 | 产出 | 验收标准 | 估时 |
|---|---|---|---|
| 0 基线冻结 | 现状度量报告：包体积、冷启动、P95、覆盖率、产物自检（结构/依赖/配置/加载探针）全绿 | 数字可复现；响应 golden 快照入库用于后续零差异比对 | 1–2 天 |
| 1 抽包与去耦 | `@cbf/runtime` 骨架（middleware + shared 平移）；`device/`、动作表、`config-probe` 迁出业务包；`prepare-env` 去掉 VSCode 读取 | 三函数行为零差异（golden 全绿）；共享层无微信符号 | 3–5 天 |
| 2 内核与入口统一 | 洋葱中间件、`defineFunction`、路由表、三形态 adapter；**`tcb-ff` 兼容性 POC** | 三函数入口改为路由声明；删除三份 `server.ts`；`cloudbase/index.ts` 手写 404 消失 | 5–8 天 |
| 3 CLI 工具链 | 统一 `cbf` 命令集（见 §12.7）：工作流动词式 + `function/env/route/template` 资源管理；参数、输出、退出码规范；配置即代码 + envKeys | 新增函数**不改任何框架脚本**即可 build + deploy；`dev` 一命令起全部；重复 deploy 无差异；publish → canary 10% → 100% → rollback 演练通过 | 6–9 天 |
| 4 安全与性能加固 | rateLimit / timeout / idempotency / 校验 / 脱敏；体积与冷启动门禁 | 安全清单逐条可测；P95 与体积在预算内 | 3–5 天 |
| 5 门禁与测试 | `@cbf/testing`、覆盖率扩至 runtime/cli、`cbf check` 规则集扩展、CI | runtime ≥85%、cli ≥70%；故意违规时门禁失败 | 3 天 |
| 6 复用与发布 | 独立框架仓、语义化版本、docs 重写、`init` 模板、迁移指南 | 空白项目 30 分钟内跑通 dev + build + deploy | 2–3 天 |

合计约 23–35 人日（单人 4–5 周）。阶段 2 的 `tcb-ff` POC 是唯一技术不确定点，先做，失败即降级。

---

## 11. 决策点与建议

### 决策 1：框架落地形态 → 先在 zhai-press 内做 monorepo，目录按"未来独立仓库"排列

- **建议**：阶段 A 把 `cloudbase/` 改为自包含 monorepo（`packages/{runtime,cli,testing}` + `cloudfunctions/`），内部 `workspace:*`；阶段 B 整体 `git mv` 成独立仓库，消费方改 `link:`。
- **理由**：抽独立仓库后最高频动作是"改框架一行 → commit → push → 重新 install"，一天几十次；`cloudbase/` 本就不在根 workspace（`README.md:6`），嵌套 monorepo 零成本。
- **代价**：框架代码仍在 zhai-press 提交历史内。
- **翻盘条件**：出现第二个消费方并行开发时立即执行阶段 B。
- **否决**：不用 git submodule（Windows + pnpm 下 node_modules 链接易失效）。

### 决策 2：是否用官方 `tcb-ff` 作运行时容器 → 本地与云端都用，且必须同源

- **建议**：`cbf dev` 内 spawn `tcb-ff --loadAllFunctions --functionsRoot=./cloudfunctions`；云端 `scf_bootstrap` 也用 `tcb-ff --port=9000`。自研 `middleware/http/server.ts` 作为 POC 不通过时的降级实现，不保留长期双轨。
- **理由**：本地/云端容器不同源是这类框架最常见的失败模式；同源后 `--timeout` / `--concurrencyLimit` / `--gracefulShutdown` / `--captureStack` / `--enableCors` 免费获得，正好补掉"无超时中间件、socket 30s 写死"的缺口。
- **POC 三条硬阈值（1 人日）**：

| 判据 | 阈值 | 不达标则 |
|---|---|---|
| event 形状兼容 | 现有 `buildCloudFunctionRequest` 可直接消费，或仅需 ≤60 行 adapter | 保留自研容器 |
| 产物体积增量 | `dist/<fn>` gzip 增量 ≤ 2 MB | 保留自研容器 |
| 冷启动增量 | P95 增量 ≤ 50 ms | 保留自研容器 |

- **POC 必测项**：GET/POST、query、header、base64 body、超时、并发限流、`requestId` 是否透传。
- **风险**：官方文档质量一般（示例存在未定义变量），`--signatureType` 仅支持 `event`。不实测不上生产。
- **POC 结论（2026-12-03，tcb-ff 1.18.2 实测）：不采用**，两条判据均不达标：
  - **event 形状不兼容**：`event` 是解析后的请求体（POST `{"a":1}` 得到 `event === {a:1}`），HTTP 信息只在 `context.httpContext` 的 `url` / `httpMethod` / `headers`，没有 `path` / `body` / `isBase64Encoded`。现有 `buildCloudFunctionRequest` 无法消费，且**原始 body 原文丢失**——设备签名验签与摘要依赖 `rawBody`，不可接受。
  - **体积不达标**：依赖树 gzip 6.88 MB / 5,226 个文件，远超 2 MB 阈值。
  - **处置**：保留自研 `server.ts` 作云端容器；`cbf dev` 的多函数网关由 CLI 自行实现（复用 `startHttpServer` 的归一逻辑），不引入 tcb-ff。

### 决策 3：输入校验选型 → 内置轻量 schema 为默认，校验器适配器为扩展点

- **建议**：自带声明式 schema，只覆盖 `type` / `required` / `length` / `range` / `enum` / `pattern`，TS 条件类型做 `Infer<>`（零运行时）；暴露 `validator` 注入点，业务可挂 zod / valibot / arktype。
- **理由**：现有 `middleware/http/json.ts` 已在做深度/键数/形状校验，扩展为声明式是增量；zod v4 约 12–14 KB gzip，会让每个函数背一份；框架替业务选校验库属越界。复杂业务规则（跨字段、状态机）本就不该由 schema 承担。
- **代价**：DX 弱于 zod（无 transform/refine 生态），用 `refine(fn)` 单钩子覆盖多数场景。
- **翻盘条件**：两个以上消费方都主动接 zod adapter → 把 zod 提为可选 peer，并在模板中默认启用（不动核心 API）。

### 决策 4：限流是否需要分布式 → P1 只做实例内分级，L5 按路由白名单开启

- **建议**：先落地 L1–L4（零 I/O、零延迟）；L5 仅保留可插拔后端接口，且只允许按路由白名单挂载（如 `/v1/invoke`、`/auth`），不做全站开启。
- **理由**：实例内限流足以抵消脚本刷、重试风暴、单连接打爆；分布式限流是每请求一次数据库读写（pgdoc 约 5–20 ms）+ CAS 重试，在 P95 敏感链路上是明显税负；真正怕刷爆的是成本型上游，这类应走 L4 日配额 + 业务持久计数（已有 `usage.service.ts`）。
- **诚实标注**：L1–L4 精度受实例数影响；需要"可证明的严格配额"时必须启用 L5 或落库计数。
- **翻盘条件**：出现以下任一即启用 L5 —— ① 上游限流错误定位到跨实例；② 账单异常；③ 合规要求"每设备每分钟 ≤ N 次"且需可审计。

### 决策 5：`sdk/` 的归属 → 拆为可选包 `@cbf/cloudbase-sdk`，只保留在用能力

> **已失效（2026-12-04）**：本决策由 `docs/adr-001-sdk-positioning.md` 取代。新定位是把 `sdk/` 建设为面向消费端的完整 `@cloudbase/js-sdk` 封装包，保留全部能力模块并补齐契约级单测与文档。以下原文仅作历史归档，不再执行。

- **建议**：`sdk/` **不进入 `@cbf/runtime`**（runtime 保持零第三方依赖、只管 HTTP 编排）。把 `core/` + `modules/database/` 抽为可选包 `@cbf/cloudbase-sdk`；其余未接线模块（`auth` / `storage` / `functions` / `ai` / `model` / `cloudrun` / `pg` / `database/listener`）**直接删除**，业务需要时按需新增并补测试。
- **理由**：`sdk/index.ts:6-8` 自述"未接线且无测试覆盖，不要按在用代码对待"；生产侧只有 `cloudfunctions/wechat/lib/repository.ts:22` 与 `cloudfunctions/cloudbase/lib/store.ts:11` 在用 `CloudBaseApp` + `DatabaseService`。`sdk/` 40 个 ts 文件中，除 `core/` 与 `modules/database/` 外的 `auth` / `storage` / `pg` / `ai` / `model` / `cloudrun` / `functions` 均为未接线代码，带进复用单元会放大维护面，也与"不写非需求代码"的既有约定冲突。
- **代价**：未来要用 storage/ai 需重新接线（但 `@cloudbase/js-sdk` 本身即官方 SDK，重新接线成本低于维护一批无人验证的封装）。
- **翻盘条件**：半年内有两个以上业务明确需要 storage/auth → 恢复为"按需包 + 测试"，而非整体保留。

### 决策汇总

按 1 → 2(POC) → 3 → 4 → 5 顺序锁定，统一采用"先最小可行、留一个明确接口、给一个量化翻盘条件"：**内 monorepo 起步、容器同源优先 `tcb-ff`、校验零依赖 + 适配器、限流实例内 + 白名单分布式、SDK 建设为完整对外封装（决策 5 已由 `docs/adr-001-sdk-positioning.md` 取代）**。动工前唯一需要先拿到数据的是决策 2 的 POC 三条阈值。

---

## 12. 工程化配套

### 12.1 多环境与防误部署

现有仅 `CLOUDBASE_TEST_ENV_ID`（集成测试用）一处多环境痕迹，缺少 test/prod 隔离与切换机制。

- 环境清单：`local` / `test` / `prod`，各自独立 envId；开关统一为 `CBF_ENV`，配置读 `.env.<env>`（`local` 回落 `.env`）。
- 三条硬约束：
  1. `prod` 部署必须显式 `--env prod`，终端回显目标 envId 前 8 位并二次确认；非交互环境需 `--yes-prod`。
  2. envId 白名单写在 `cbf.config.ts`，不在列表内直接拒绝部署。
  3. `test` 与 `prod` 的主密钥必须不同，`cbf check` 校验；禁止把 prod 密钥注入 PR 流水线。
- `cloudbaserc.json` 改为构建产物；`dist/`、`.env*`（除 `.env.example`）、`.cbf/` 全部 gitignore。

### 12.2 CI/CD 流水线

| 阶段 | 命令 | 门禁 |
|---|---|---|
| PR 校验 | `cbf check` → `pnpm test` → `cbf build` → `cbf verify` | 任一失败阻断合并 |
| 体积回归 | `cbf build --report` 与 `baseline.json` 对比 | 单函数 gzip 超基线 110% 告警，超 130% 阻断 |
| 主干部署 test | `cbf deploy --env test` → `cbf smoke --env test` | 冒烟失败即停止，不进入生产 |
| 生产发布 | 人工审批 → `cbf deploy --env prod --canary 10` → 观测 30 min → `cbf release --traffic 100` | 观测期错误率超基线 2 倍时由监控告警触发人工 `cbf rollback`（框架不内置监控与自动判定） |

- Secret：envId / APIKey / 主密钥只存 CI Secret 存储，`cbf` 只读环境变量，不落仓库、不落日志。
- 框架仓库自身单列一条发布流水线（`pnpm pack` → 版本号与 CHANGELOG 校验 → 发布）。

### 12.3 版本发布与回退（平台能力已核实）

CloudBase 云函数以 `$LATEST` + 不可变版本 + 别名管理流量，`tcb fn config-route <fn> <v1> <t1> [v2] [t2]` 支持按比例分发。由此得出：

- **部署只更新 `$LATEST`；灰度与回退必须先 `tcb fn publish <fn>` 生成不可变版本。**
- `cbf release` = `fn publish` + 记录版本号与产物 sha256 到 `.cbf/releases.json`。
- 灰度：`cbf deploy --canary 10` 内部调 `config-route`。
- 回退：`cbf rollback <fn> <version>` = `config-route <fn> <version> 100`，秒级生效，无需重新上传。
- **这是现有流程的真实缺口**：`deploy-functions.mjs` 只到 `$LATEST`，出问题只能重跑旧产物。

### 12.4 度量方法（性能与体积怎么测）

| 指标 | 方法 |
|---|---|
| 包体积 | `cbf build --report` 输出每函数 `dist` 实际大小与 gzip，与 `baseline.json` 比对 |
| 冷启动 | 云端连续触发（或新环境首调），`tcb fn invoke` 往返 + 日志 `durationMs`，采样 ≥30 次取 P95 |
| 热路径 P95 | 本地网关压测（1k 次）+ 云端日志聚合，两者分别记录，不混用 |
| 内存峰值 | 平台监控面板按周采样 |
| 覆盖率 | `pnpm test:coverage` 输出 per-package 表格，进 CI 报告 |

### 12.5 测试金字塔

| 层 | 范围 | 外部依赖 | 执行时机 |
|---|---|---|---|
| 单元 | 纯函数、schema、路由匹配、脱敏器 | 无 | 每次提交 |
| 契约 | 包络 / 安全头 / CORS / 413 / 405 / 429 / 超时 | 无 | 每次提交，新增中间件必须补 |
| 集成 | 连 test envId + mock 上游 | 有 | 主干必跑 |
| 端到端 | 本地网关 → 真实 handler → mock 上游 | 本地 | 主干必跑 |

覆盖率门禁：runtime ≥85%、cli ≥70%、业务函数沿用现有口径；共享层不达标不合并。

### 12.6 版本与兼容策略

- `@cbf/*` 遵循 semver；`runtime` 与 `cli` 同版本号发布，`cli` 对 `runtime` 的 peer 范围锁到 minor。
- 支持矩阵：Node ≥20（云端建议 `Nodejs24.11`）；`@cloudbase/cli` 锁定到已验证 minor（部署依赖其 `fn deploy` / `routes` 行为）。
- 破坏性变更只走大版本，附 codemod（`cbf migrate v1-to-v2`）与迁移文档；**不提供运行时兼容分支**（与项目既有约定一致）。
- `@cloudbase/functions-framework` 在 `package.json` 与 `scf_bootstrap` 中锁精确版本，升级须重跑 POC 三阈值。

### 12.7 脚本与命令规范

参照的成熟案例（GitHub 实证）：

| 案例 | 已核实做法 |
|---|---|
| Vercel CLI（`vercel/vercel`，16,717★） | 混合命名：核心工作流动词式（`dev` / `build` / `deploy` / `link` / `pull` / `rollback`），资源管理名词-动词式（`env add` / `project list` / `dns remove`）；全局 `--yes` / `--prod` / `--environment` / `--scope` / `--json`；明确建议 CI 用 `VERCEL_TOKEN` 环境变量而非 `--token`，因为参数会进入进程列表与日志 |
| CloudBase CLI（`TencentCloudBase/cloudbase-cli`） | 源码按资源域组织 `src/commands/{env,functions,gateway,cloudfunction,hosting,storage,run,db,…}`，配套 `help.ts` / `logger.ts` / `error.ts` / `completion/`；命令形如 `fn deploy` / `routes add` / `env use` |
| Nest CLI（`nestjs/nest-cli`，2,211★） | `new` / `generate` / `build` 动词式，schematics 驱动生成；布尔否定用 `--no-observe` 而非 `--observe=false` |
| Hono（`honojs/create-hono`） | 脚手架即包名：`npm create hono@latest` |

**统一命令集**

| 类别 | 命令 | 说明 |
|---|---|---|
| 工作流动词式 | `cbf init [dir]` | 生成消费方骨架 |
| | `cbf dev [--only <fn>] [-w] [--port <n>]` | 本地多函数网关 |
| | `cbf build [--report]` | 打包并输出体积报告 |
| | `cbf verify` | 产物自检 |
| | `cbf check` | 规范门禁 |
| | `cbf test [--coverage]` / `cbf test:integration` | 单元契约测试 / 集成测试 |
| | `cbf deploy [--env <e>] [--dry-run] [--yes-prod]` | 构建 + 自检 + 部署 |
| | `cbf smoke [--env <e>]` | 部署后冒烟 |
| | `cbf release [--canary <n>] [--traffic <n>]` | 发布不可变版本 / 灰度 |
| | `cbf rollback <fn> <version>` | 版本回退 |
| | `cbf types` | 生成前端类型契约 |
| 资源名词-动词式 | `cbf function add / list / remove <name>` | 函数脚手架与清单 |
| | `cbf env add / list / use / remove <name>` | 环境配置 |
| | `cbf route list / add / remove <path>` | 网关路由 |
| | `cbf template list / validate` | 模板管理 |

命名硬规则：工作流动词式、资源名词-动词式；全小写 kebab-case；参数 `--kebab-case`；**不做同义别名或简写**；位置参数只用于资源标识。禁止 `cbf doDeploy` / `cbf fn-deploy` / `cbf generate:function` 这类混用。

**参数与凭据**

- 全局参数：`-e, --env <local|test|prod>`、`--json`、`--dry-run`、`--verbose`、`--yes`。
- 环境用名称不用 ID：`--env prod` 由 `cbf.config.ts` 白名单映射到 envId；**禁止 `--envId` 直传**。
- 布尔否定用 `--no-xxx`（对齐 Nest CLI），不用 `--xxx=false`。
- **禁止 `--token` / `--secret` / `--apikey` 命令行参数**；凭据只从环境变量、`.env`、CI Secret 读取（对齐 Vercel 的明确建议）。
- 危险操作需 `--yes-prod` 独立确认；`--dry-run` 与 `--yes` 同时出现报 `E_USAGE`。

**输出与退出码**

- stdout 只写结果，stderr 写诊断；TTY 彩色、非 TTY 纯文本；`--json` 固定 schema `{ command, ok, env, data, error, durationMs }`。
- 构建/部署/校验逐函数输出一行 `函数名 | 体积 | 路由 | 状态`，不用汇总数字代替明细。
- 错误 payload 不含堆栈、密钥、envId，与业务包络同等脱敏。

| 退出码 | 含义 |
|---|---|
| 0 | 成功 |
| 1 | 未分类失败 |
| 2 | `E_USAGE` 用法错误 |
| 3 | `E_CONFIG` 配置缺失或非法 |
| 4 | `E_CHECK` 门禁失败 |
| 5 | `E_BUILD` 构建 / 产物自检失败 |
| 6 | `E_AUTH` 认证 / 权限失败 |
| 7 | `E_NETWORK` 网络 / 超时 |
| 130 | 用户中断 |

**`package.json` scripts 映射**

- 消费方统一：`dev` / `build` / `verify` / `check` / `test` / `test:integration` / `deploy` / `release` / `rollback` / `smoke` / `types`，每项一行映射到 `cbf <command>`。
- 禁止在 scripts 里写硬编码 envId、绝对路径、多段链式命令；禁止用 `predeploy` 隐式切换环境。
- 框架仓库自身：`build` / `typecheck` / `lint` / `test` / `coverage` / `audit` / `check` / `release`。

**实现约束**

1. 单一 bin `cbf`；子命令按资源域分目录，动态 `import()` 懒加载（对齐 webianone `cli/src/index.ts` 的 `COMMANDS` 常量 + 类型守卫做法）。
2. 命令描述与 help 同源生成，`cbf help <cmd>` 输出可用示例。
3. 所有命令共享 context（cwd / env / logger / dryRun），`.env` 只解析一次。
4. handler 纯函数化、I/O 经 context 注入，保证可单测；`--json` 输出必须可序列化。
5. `cbf check` 增加一条规则校验消费方 scripts 与命令名一致，漂移即失败。

**现有散装脚本迁移**

| 现状 | 目标命令 |
|---|---|
| `scripts/build/prepare-env.mjs` | `cbf env add` / `cbf env use` |
| `scripts/build/build-functions.mjs` | `cbf build` |
| `scripts/build/verify-bundle.mjs` | `cbf verify` |
| `scripts/deploy/deploy-functions.mjs` | `cbf deploy` |
| `scripts/gate/check-standards.mjs` | `cbf check` |
| `scripts/gate/merge-coverage.mjs` | `cbf test --coverage` |
| `scripts/template/template.mjs` | `cbf function add / list / remove`、`cbf template list / validate` |
| `scripts/ops/*.ts` | 留在业务侧，不进框架 CLI |

---

## 13. 技术债清理清单（阶段 1–2 一并处理）

| 对象 | 处置 |
|---|---|
| `middleware/http/server.ts` + 三份 `server.ts` + 三份 `scf_bootstrap` | `tcb-ff` POC 通过则删除；否则收进 `cli` 的 dev/deploy 生成器 |
| `shared/config-probe.ts:57-69` 的 `CLOUDBASE_MASTER_KEY*` 判断 | 拆为通用 `probe({ required, optional })` + 业务声明 |
| `shared/action-manifest.ts`（写死 57） | 移入业务包，由业务构建期生成 |
| `middleware/device/*`（`constants.ts:9-13` 表名、`:17` 默认动作、`messages.ts` 文案） | 迁入业务包 `@zhai/wechat-auth`（zhai-press 侧，不随框架发布），表名/文案/动作全部改为注入 |
| `cloudfunctions/cloudbase/lib/config.ts:22-34` 硬编码微信动作前缀 | 同上迁出 |
| `sdk/` 未接线模块（`auth` / `storage` / `pg` / `ai` / `model` / `cloudrun` / `functions`） | 见决策 5：保留 `core` + `modules/database`，其余删除 |
| `health/lib/response.ts:28` 与 `cloudbase/lib/response.ts:29` 重复工具 | 统一到 `@cbf/runtime` 的包络构造器 |
| `docs/middleware-security.md:59,81` 失效引用 | 随文档重写修复 |
| `docs/deployment.md` 的集合/索引/VPC 段落 | 拆出为业务侧文档；框架侧只留"函数 + 路由 + env" |
| 散装 `scripts/**/*.mjs`（build / deploy / gate / template） | 合入单一 bin `cbf` 子命令（映射见 §12.7）；`scripts/ops/*.ts` 留在业务侧 |

---

## 14. 交付验收清单（DoD）

框架本身：

- [ ] 空白项目 `cbf init` → `cbf dev` 30 分钟内跑通
- [ ] 新增函数只改 `cloudfunctions/` 目录，构建脚本零改动
- [ ] 三形态（http / event / timer）同一入口可用
- [ ] 安全强制项逐条有自动化契约测试
- [ ] 覆盖率达标，且门禁在故意违规时确实失败
- [ ] 部署幂等：重复 `cbf deploy` 无变更、无异常
- [ ] 版本发布与回退演练成功（publish → canary 10% → 100% → rollback）
- [ ] 本地/云端容器同源，或 POC 降级决策已写入 ADR

迁移（zhai-press）：

- [ ] 三个函数行为零差异（golden 快照全绿）
- [ ] 共享层无微信业务符号
- [ ] `cloudbaserc.json`、`.env` 均不在版本库
- [ ] `functionEnvAllowList`、`tsconfig` include 手工登记全部消失

---

## 15. 待验证事项

| 项 | 方式 | 阻塞阶段 |
|---|---|---|
| `tcb-ff` 的 event 形状是否与平台 HTTP 事件一致 | 本地 POC 抓取 event 结构，与 `middleware/http/types.ts:9-19` 对比 | 阶段 2 |
| `tcb-ff` 多函数模式的路径映射规则 | POC 实测 `/fn/path` 与 `/<fn>/<path>` 两种假设 | 阶段 2 |
| `tcb-ff` 随包上传后的体积与冷启动影响 | 打包后实测 gzip 与 P95 | 阶段 2 |
| 现有 `dist` 产物体积/冷启动基线 | 阶段 0 实测 | 阶段 0 |
| `pgdoc` 分布式限流 CAS 的真实延迟与失败率 | 集成环境压测 | 阶段 4（仅 L5 需要） |
| `.env` 单来源后 VSCode 扩展侧如何写入 envId | 与插件侧设置项对齐（当前 `zhai.cloudbase.envId`） | 阶段 3 |
| 云开发环境（非 SCF 直连）是否同样支持 `fn publish` / `config-route` | 在 test 环境手工执行一次 | 阶段 3 |
| `sdk/` 未接线模块是否随框架发布 | 见决策 5 | 阶段 1 |

---

## 16. 执行记录（滚动更新）

### 批次 1 — 2026-12-03：运行时包边界建立（阶段 0 + 阶段 1-A）

**范围与目标**：把 `middleware/` 与 `shared/` 从 `cloudbase/` 顶层平移进 `cloudbase/packages/runtime/src/`，建立可复用包的物理边界，为后续业务去耦与独立包发布铺路。只做目录与引用调整，**不改任何逻辑**。

**完成事项**

| 项 | 结果 |
|---|---|
| 目录平移 | `middleware/`（40 个 ts）与 `shared/`（8 个 ts）用 `git mv` 迁入 `packages/runtime/src/`，保留文件历史 |
| 源码引用重写 | 53 个文件 / 101 处：3 个云函数（index / server / lib / routes）、6 个 ops 脚本、9 个测试文件、1 个模板 |
| 配置同步 | `tsconfig.json` include、`eslint.config.mjs` 的 files、`check-standards.mjs` 的 `sharedRoot` 与反向依赖正则、`action-manifest.mjs` 快照写入路径、模板 `registry.json` 的 `sourceModules` |
| 文档同步 | README 与 architecture 目录树、architecture / middleware-security 的相对链接、模板 README 示例、函数级 tsconfig 注释；新增 `packages/runtime/README.md` |
| 脚手架回归 | 实际执行 `template scaffold probe-tmp`，生成后的 import 正确重写为 `../../packages/runtime/src/...`，验证后删除探测目录 |

**行为不变的验证**

| 检查项 | 基线 | 重构后 |
|---|---|---|
| `typecheck` | 0 错误 | 0 错误 |
| 单元测试 | 13 文件 / 211 用例 | 13 文件 / 211 用例，全通过 |
| `check:standards` | 9 项 0 问题 | 9 项 0 问题 |
| `eslint .` | 通过 | 通过 |
| 产物自检 | 3 函数 0 失败 | 3 函数 0 失败 |
| 产物体积 | 65.0 / 9.2 / 331.8 KiB（gzip 22.5 / 3.9 / 85.8） | 完全一致 |
| 产物指纹 | — | `cloudbase/index`、`cloudbase/server`、`health/index`、`wechat/index`、`wechat/server` 逐字节一致；`health/server` 体积一致但 hash 变化（esbuild 模块符号顺序受路径长度影响），已用 HTTP 冒烟验证：`GET /health` 返回 200 与六字段包络 |

**留给后续批次**

- 阶段 1-B：`middleware/device/`、`shared/config-probe.ts`、`shared/action-manifest.ts` 的业务去耦（迁出微信语义）。
- 阶段 1-C：`prepare-env.mjs` 去掉 VSCode `settings.json` 读取，配置只来自 `.env`。
- 阶段 2：洋葱中间件内核、`defineFunction`、声明式路由表、三形态 adapter、`tcb-ff` 兼容性 POC。

### 批次 2 — 2026-12-03：业务去耦与宿主解耦（阶段 1-B + 1-C）+ tcb-ff POC

**范围与目标**：把微信业务语义从框架层剥离，把宿主（VSCode）耦合从构建脚本剥离；并完成决策 2 的 POC 判定。

**完成事项**

| 项 | 结果 |
|---|---|
| 设备鉴权域迁出 | `middleware/device/` 12 个文件 → `packages/wechat-auth/src/`；`middleware` 汇总出口不再包含任何设备鉴权符号 |
| 动作快照迁出 | `shared/action-manifest.ts` → `packages/wechat-auth/src/action-manifest.ts`，构建脚本写入路径同步 |
| 配置探针通用化 | 删除 `shared/config-probe.ts`，新增通用 `shared/env-probe.ts`（`required` / `optional` / `validate`）；`CLOUDBASE_*` 键名与主密钥形状校验移入 `cloudfunctions/health/lib/config.ts` |
| 宿主解耦 | `prepare-env.mjs` 删除 VSCode `settings.json` 解析，envId 缺失只告警并由构建期必填校验阻断；`.env.example` 与 `getting-started.md` 同步 |
| 新增门禁 | `check-standards` 增加「运行时纯净」规则：`packages/runtime` 内禁止 `wx_` / `CLOUDBASE_` / `cloudbase.`（9 项 → 10 项） |
| 引用重写 | 34 个文件 / 43 处（云函数、ops、测试、业务包内部） |
| 新增测试 | `__tests__/cloudbase/unit/env-probe.test.ts`（6 项） |

**验证**

| 检查项 | 结果 |
|---|---|
| `typecheck` | 0 错误 |
| 单元测试 | 14 文件 / 217 用例全通过（原 211 + 新增 6） |
| `check:standards` | 10 项 0 问题 |
| `eslint .` | 0 错误 |
| 产物自检 | 3 函数 0 失败 |
| 产物指纹 | `cloudbase` 与 `wechat` 与批次 1 逐字节一致；`health` 因探针拆分 9.2 → 9.5 KiB（+3.3%，在 110% 预算内） |
| 运行时行为 | `GET /health` 返回 200，`windowSeconds=300`、`apiVersion=v1`、`actionCount=57`、`isConfigReady=true`，六字段与 meta 字段名完全一致 |

**POC 结论**：`tcb-ff` 不采用（event 丢失 rawBody、体积 +6.88 MB gzip），详见第 11 节决策 2。

### 批次 3 — 2026-12-03：编排层落地与 health 迁移（阶段 2-A）

**范围与目标**：建立声明式入口内核（路由表 + 洋葱中间件 + `defineFunction`），并迁移最简单的 `health` 验证内核；`cloudbase` 与 `wechat` 保持不动，用产物指纹证明未受影响。

**完成事项**

| 项 | 结果 |
|---|---|
| 路由表 | `packages/runtime/src/core/router.ts`：静态路径 Map + `:param` 正则预编译；404 / 405（含 `allowed` 列表）；同一「方法 + 路径」重复注册直接抛错；尾斜杠与前导斜杠归一 |
| 中间件管道 | `core/pipeline.ts`：洋葱模型，`next()` 重入抛错；与既有 `HttpGuard` 并存（守卫在管道之前） |
| 声明式入口 | `core/define-function.ts`：`Omit<HttpFunctionOptions, 'dispatch'>` 透传全部入口能力；`notFound` / `methodNotAllowed` 由业务声明；路由未命中不执行中间件 |
| 包边界 | `core/` 为独立出口，不并入 `middleware` barrel——保证未迁移函数的产物逐字节不变 |
| health 迁移 | 删除手写 path / method 判定，改为一条 `GET /health` 路由；404/405 由路由表 + 业务钩子生成 |
| 新增测试 | `router.test.ts`（7 项）：静态匹配、405 allowed、404、动态段参数、路径归一、动态段 405、重复注册抛错；`pipeline.test.ts` 合并入同一文件（4 项）：洋葱顺序、短路、`next()` 重入、异常冒泡 |

**验证**

| 检查项 | 结果 |
|---|---|
| `typecheck` | 0 错误 |
| 单元测试 | 15 文件 / 228 用例全通过（原 217 + 新增 11） |
| `eslint .` | 0 错误 |
| `check:standards` | 10 项 0 问题 |
| 产物自检 | 3 函数 0 失败 |
| 产物指纹 | `cloudbase`（`DD1F4D88…`）与 `wechat`（`FC5ABCB5…`）与批次 2 逐字节一致；`health` 9.5 → 11.8 KiB（含路由与管道） |
| 运行时行为 | HTTP 冒烟三分支：`GET /health` → 200；`POST /health` → 405 `METHOD_NOT_ALLOWED` /「该路径只接受 GET」；`GET /nope` → 404 `NOT_FOUND` /「路径不存在」，与迁移前完全一致 |

**未做（批次 4）**：`cloudbase` 与 `wechat` 的入口迁移。两者需要路由表先支持「前缀匹配」（`wechat` 的 `path.startsWith(ENDPOINTS.ipsPrefix)`）与「嵌套子路由」（`cloudbase` 的 devices / info / pairing 三组），这部分单独开展以控制风险。

### 批次 4 — 2026-12-03：wechat 入口迁移（阶段 2-B）

**范围与目标**：补齐路由表的前缀匹配能力，迁移 `wechat`（最大函数），删除手写 `dispatch` 与 `dispatchRequest` 适配层；`cloudbase` 保持不动。

**完成事项**

| 项 | 结果 |
|---|---|
| 通配方法 | 路由表支持 `method: '*'`：不参与方法判定，由 handler 自行校验（保住各端点差异化的 405 文案） |
| 通配段 | 支持末尾 `*` 段（`(.*)`），匹配剩余任意路径；非末尾通配注册即抛错 |
| 路径语义 | **不做尾斜杠归一**：`/health` 与 `/health/` 视为不同路径，与迁移前的精确匹配一致，不放宽路由边界 |
| 未命中钩子 | `notFound` + `methodNotAllowed` 合并为单一 `onMiss(ctx, miss)`：404/405 的形状与文案由业务完全掌控 |
| wechat 迁移 | 5 条路由声明替代 `if/else` 分派；删除 `dispatch` 与 `dispatchRequest`；`handleIpDeletion` 走 `/v1/security/ips/*` 通配；`onMiss` 抛 `ProxyError` 复用既有错误归一 |
| 新增测试 | `router.test.ts` 增加 4 项：通配方法、通配段（含空串/多段）、非末尾通配抛错、无 405 |

**验证**

| 检查项 | 结果 |
|---|---|
| `typecheck` / `eslint` | 0 错误 |
| 单元测试 | 15 文件 / 232 用例全通过（原 228 + 新增 4） |
| `check:standards` | 10 项 0 问题 |
| 产物自检 | 3 函数 0 失败 |
| 产物体积 | `wechat` 331.8 → 334.4 KiB（gzip 85.8 → 86.8，+1.2%）；`health` 11.8 → 11.9 KiB |
| 产物指纹 | `cloudbase` `DD1F4D88…` 与批次 3 一致（未迁移函数零影响） |
| 契约回归 | 228 项既有用例（含 wechat 的 404 / 405 / 401 / 413 / 动作未知）全部通过 |

**未做（批次 5）**：`cloudbase` 入口。其分派含两个维度——路径（`/api/device*`、`/api/info`、`/`）与请求体 `action`（`pairingCode.issue`），且三个子路由各自是独立的 `createHttpFunction` 实例；需先决定"子路由是否合并为单一路由表"，再迁移。

### 批次 5 — 2026-12-03：cloudbase 三合一（阶段 2-C）

**范围与目标**：把 `cloudbase` 的三层嵌套入口（统一入口 → authHandler / infoHandler）合并为**单一路由表**，消除重复的 `createHttpFunction` 与手写分派；`wechat`、`health` 不动。

**完成事项**

| 项 | 结果 |
|---|---|
| 路由合并 | 6 条设备端点 + `/info` + `/` 共 8 条路由统一注册在入口 |
| 删除嵌套入口 | `routes/auth.ts` 的 `authHandler`、`routes/info.ts` 的 `infoHandler` 删除；改为 `deviceRoutes` 与 `handleInfo` |
| 配对码兼容 | 根路径处理器先识别 `body.action === 'pairingCode.issue'`，否则交给云开发信息；非配对码分支不写请求日志 |
| 方法校验顺序 | 设备端点先置 `device.auth/unknown` 再断言方法，保证 405 响应的 `action` 与迁移前一致 |
| 日志分流 | 按 `scope.action` 前缀选择 `device-auth` / `cloudbase-info` 两个 logger；配对码分支跳过 |
| 网关补全 | `main` 保留一层 `readHttpPath` + `withPath` 包装（Web 函数网关可能剥掉 `/cloudbase`，属形态差异而非路由职责） |

**验证（固定事件基线逐条比对，迁移前 vs 迁移后）**

| # | 请求 | 结果 |
|---|---|---|
| 1 | `POST /v1/unknown` | 404 `NOT_FOUND`「路径不存在」/ action=null |
| 2 | `GET /cloudbase/device/auth.pair` | 405「该端点只接受 GET」/ action=`device.auth/unknown` |
| 3 | `POST /cloudbase/device/auth.pair` | 400「配对码与设备名必须是字符串」/ action=`device.auth/pair` |
| 4 | `GET /cloudbase/device/auth.devices` | 401「缺少或错误的会话凭据」/ action=`device.auth/devices` |
| 5 | `GET /cloudbase/info` | 401 / action=`cloudbase/info` |
| 6 | `GET /info` | 401 / action=`cloudbase/info` |
| 7 | `GET /` | 401 / action=`cloudbase/info` |
| 8 | `POST /`（action=other） | 405「该路径只接受 GET」/ action=`cloudbase/info` |
| 9 | `POST /`（action=pairingCode.issue，凭据错误） | 401「配对码签发凭据无效」/ action=null |

9 条全部与迁移前一致（状态码、错误码、文案、action、requestId 是否存在）。

| 检查项 | 结果 |
|---|---|
| `typecheck` / `eslint` | 0 错误 |
| 单元测试 | 15 文件 / 232 用例全通过 |
| `check:standards` | 10 项 0 问题 |
| 产物自检 | 3 函数 0 失败 |
| 产物体积 | `cloudbase` 65.0 → 67.0 KiB（gzip 22.5 → 23.4，+4%），仍含路由表与管道 |

**阶段 2 收尾状态**：三个云函数入口已全部改为声明式路由，`createHttpFunction` 在业务代码中不再直接出现。三份 `server.ts` 仍保留（每份 2 行），"构建期生成"属阶段 3 的 CLI 能力。

### 批次 6 — 2026-12-03：`@cbf/cli` 骨架与命令（阶段 3-A）

**范围与目标**：建立单一 `cbf` 入口，统一命令命名、参数、输出与退出码；先以转发既有 `scripts/` 实现为主，保证行为零差异。

**完成事项**

| 项 | 结果 |
|---|---|
| 包骨架 | `packages/cli`（`type: module`、`bin: cbf`、`engines: node>=20`） |
| 入口 | `src/index.mjs`：命令表、帮助、版本、`CliError` → 稳定退出码 |
| lib | `args.mjs`（`--key value` / `--key=value` / `-e value`）、`context.mjs`（root / json / dryRun）、`errors.mjs`（退出码表）、`exec.mjs`（子进程封装，JSON 模式捕获输出） |
| 流水线命令 | `build` / `verify` / `check` / `deploy`，退出码按阶段映射（`E_CONFIG` / `E_BUILD` / `E_CHECK`） |
| 资源命令 | `env list`（只输出键名与是否填写）、`function list/add/remove`、`template`（转发） |
| scripts 对齐 | `cloudbase/package.json` 的 `build` / `verify:bundle` / `check:standards` / `deploy` 改指向 CLI，另加 `cbf` |
| 显式拒绝 | `deploy --dry-run` 返回 `E_USAGE`（差异比对未实现，不静默忽略） |
| 新增测试 | `cli.test.ts`（5 项）：版本、帮助、未知命令退出码、`--json` 契约、`env list` 不含取值 |

**验证**

| 检查项 | 结果 |
|---|---|
| `cbf --version` | `0.1.0` |
| `cbf function list` | 3 个函数，入口 / Web 入口 / 启动脚本 / README 全为「是」 |
| `cbf env list` | 7 个键，仅显示是否填写 |
| `cbf check` / `cbf verify` / `cbf build` | 均通过，退出码 0 |
| `pnpm --dir cloudbase run build` | 经 CLI 执行成功 |
| `cbf nope` / `cbf deploy --dry-run` | 退出码 2，`E_USAGE` |
| 单元测试 | 16 文件 / 237 用例全通过（原 232 + 新增 5） |
| `eslint` | 0 错误 |

**未做（批次 7）**：`cbf dev`（自研多函数网关）、`cbf init`、`cbf types`、`cbf route`；以及把三份 `server.ts` 与 `scf_bootstrap` 改为构建期生成（依赖 `function.config.ts` 配置即代码）。

### 批次 7 — 2026-12-03：配置即代码与入口文件生成（阶段 3-B）

**范围与目标**：把 `timeout` / `memorySize` / `runtime` / `triggers` / `envKeys` 收敛到
`cloudfunctions/<name>/function.config.ts`；由构建期按 `triggers` 生成 `server.js` 与 `scf_bootstrap`；
删除三份手写入口文件、三份启动脚本与全局环境变量登记表。

**完成事项**

| 项 | 结果 |
|---|---|
| 配置加载器 | 新增 `scripts/build/lib/function-config.mjs`：esbuild 转译 → `vm` 沙箱执行（禁 `require`）→ 字段校验（name 与目录一致、timeout 1–900、memory 仅 1024/2048/3072、triggers 类型、http 必带 `path`、envKeys 显式声明） |
| 函数配置 | `cloudfunctions/{health,wechat,cloudbase}/function.config.ts`；health/wechat 声明 http 触发（`/health`、`/wechat`），cloudbase 为 event |
| 环境变量 | 构建期由 `envKeys` 生成 `{{env.*}}` 模板，替代 `functionEnvAllowList`；未声明或未展开即中止 |
| 入口生成 | `triggers` 含 http 时用 esbuild `stdin` 生成 `server.js`（`startHttpServer(main)`），并写入 `scf_bootstrap`（`0o755`） |
| 删除文件 | 三份 `server.ts` + 三份 `scf_bootstrap`（共 6 个文件） |
| tsconfig | include 由三个函数目录逐个登记改为 `cloudfunctions/**/*.ts` |
| 门禁 | 五件套（新增 `function.config.ts`）；规则 1 复用构建期同一套校验，避免「门禁过、构建炸」 |
| 模板 | 模板新增 `function.config.ts`；registry `files` 同步；`scaffold` 自动改写配置的 `name` 与 http `path`；过时提示（"改 tsconfig include / 登记白名单"）已修正 |

**验证**

| 检查项 | 结果 |
|---|---|
| `typecheck` / `eslint` | 0 错误 |
| `cbf check` | 10 项 0 问题 |
| `cbf build` | 3 函数全部完成；`cloudbaserc.json` 含 3 个函数 |
| `cbf verify --allow-empty-env-id` | 3 函数 0 失败 |
| 单元测试 | 16 文件 / 237 用例全通过 |
| 生成形态 | `health` / `wechat` 有 `server.js` + `scf_bootstrap`；`cloudbase`（event）两者均无，符合配置 |
| 产物体积 | 与批次 6 完全一致：index 67.0 / 11.9 / 334.4 KiB；server 5.5 / 87.5 KiB |
| 产物指纹 | 三个 `index.js` 与批次 6 逐字节一致（配置化未改变业务产物） |
| 脚手架闭环 | `cbf function add probe-http` → `cbf check` 通过 → `cbf build` 成功（event 形态无 `server.js`）→ `cbf function remove`；全程未改任何框架脚本 |

**未做（批次 8）**：`cbf dev`（自研多函数网关，含路由打印与端口分配）、`cbf init`、`cbf types`、`cbf route`；
以及把 `cbf build` / `cbf verify` / `cbf check` / `cbf deploy` 的实现从 `scripts/` 内联进 CLI。

### 批次 8 — 2026-12-03：本地调试链路与配置类型（阶段 3-C）

**范围与目标**：落地 `cbf dev` 多函数网关与 `cbf invoke`（Event 形态调试），并为 `function.config.ts`
提供类型约束；本地 event 归一复用 runtime 的适配层，保证与云端同源。

**完成事项**

| 项 | 结果 |
|---|---|
| 本地网关 | `cbf dev [--only <fn>] [--port <n>]`：读 `.env` 注入 → 按 `triggers` 加载 http 函数 → 单端口按前缀分发（最长前缀优先）→ 启动打印路由表；端口占用自动顺延最多 20 次 |
| 单次调用 | `cbf invoke <fn> --event <json\|@文件>`：打包加载指定函数并调用 `main`，输出完整响应；状态码 ≥400 时退出码 1 |
| 同源保证 | `runtime/middleware/http/server.ts` 导出 `toHttpEvent` / `writeResponse`，dev 直接复用——本地与云端的 event 形状、请求体读取、响应写回完全一致 |
| 模块加载 | 新增 `lib/bundle.mjs`：esbuild 打包为临时 CJS 后 require（清缓存以支持重复加载）；`@cloudbase/js-sdk` 保持 external |
| 环境注入 | 新增 `lib/env-inject.mjs`：与构建期同一份 `loadEnvFile`，已存在的环境变量不覆盖 |
| 配置类型 | 新增 `packages/cli/src/config.ts`：`FunctionConfig` / `FunctionTrigger` + `defineFunctionConfig`（类型 + 恒等函数）；四个配置（3 函数 + 模板）已改用 |
| 脚手架 | `scaffold` 对 `function.config.ts` 追加相对 import 深度重写（模板 → 目标目录） |
| 忽略规则 | 根 `.gitignore` 增加 `.cbf/`（dev / invoke 的临时产物） |

**验证**

| 检查项 | 结果 |
|---|---|
| `typecheck` / `eslint` | 0 错误 |
| `cbf check` | 10 项 0 问题 |
| `cbf build` | 3 函数完成，体积与批次 7 完全一致（67.0 / 11.9 / 334.4 KiB） |
| 单元测试 | 16 文件 / 237 用例全通过 |
| `cbf dev` 冒烟 | `GET /health` → 200 `ok=true`；`GET /wechat/v1/unknown` → 404 `NOT_FOUND`（函数内）；`GET /nope` → 404 `NOT_FOUND`（网关层） |
| 启动日志 | 打印 `.env` 注入键数、实际端口、两条 http 路由与 event 形态函数提示 |
| `cbf invoke` | `cloudbase` + `GET /cloudbase/info` → 401 `AUTH_INVALID`，返回六字段包络与 6 项安全响应头，退出码 1 |

**未做（批次 9）**：`cbf init`、`cbf types`、`cbf route`、`--watch` 热重启；
以及把 `build` / `verify` / `check` / `deploy` 的实现从 `scripts/` 内联进 CLI。

### 批次 9 — 2026-12-03：契约导出与热重载（阶段 3-D）

**范围与目标**：补 `cbf types` 生成端点契约，补 `cbf dev -w` 热重载；两者都可独立验证，且不改变线上产物。

**完成事项**

| 项 | 结果 |
|---|---|
| 契约导出 | `cbf types` 从各 `function.config.ts` 派生 `types/endpoints.json` 与 `types/endpoints.d.ts`；包络类型 re-export `runtime/shared/envelope`，不另写一份 |
| 幂等 | 输出不含时间戳，二次生成逐字节一致（可入 CI 比对漂移） |
| 类型联合 | d.ts 生成 `FunctionName` 与 `HttpRoute` 字面量联合，消费方可直接收窄 |
| 热重载 | `cbf dev -w`：监听 `cloudfunctions/` 与 `packages/`，300ms 防抖，重建路由表并原位替换；失败保留旧路由并打印原因 |
| 类型检查覆盖 | `tsconfig` include 增加 `packages/cli/src/**/*.ts` 与 `types/**/*.d.ts` |

**验证**

| 检查项 | 结果 |
|---|---|
| `cbf types` | 生成 3 个函数契约；d.ts 中 `FunctionName = 'cloudbase' \| 'health' \| 'wechat'`、`HttpRoute = '/health' \| '/wechat'` |
| 幂等性 | 连续两次生成的 `endpoints.d.ts` SHA256 一致 |
| 热重载 | 启动 `dev -w` 后 touch `health/index.ts`，5 秒内输出「已重载：2 个 http 函数 / 1 个 event 函数」 |
| `tsc --noEmit` / `eslint` | 0 错误 |
| `cbf check` | 10 项 0 问题 |
| 单元测试 | 16 文件 / 239 用例全通过 |

**本轮修复**：`fs.watch` 首参不接受路径数组，改为为函数目录与 `packages/` 各起一个 watcher（原实现启动即抛 `E_INTERNAL`）。

**未做（批次 10）**：`cbf init`、`cbf route`；把 `build` / `verify` / `check` / `deploy` 的实现从 `scripts/` 内联进 CLI；`cbf check` 增加「types 与配置一致」的漂移检测。

### 批次 10 — 2026-12-03：契约漂移门禁与构建内联（阶段 3-E）

**范围与目标**：把「契约生成」与「契约校验」收敛到同一份收集逻辑，防止改配置不重跑 `cbf types`；
把 `cbf build` 从 spawn 改为直接调用导出的 `buildAll`，少一层进程。

**完成事项**

| 项 | 结果 |
|---|---|
| 契约收集 | 新增 `scripts/build/lib/function-contract.mjs`：`cbf types` 与 `cbf check` 共用同一口径 |
| 漂移门禁 | `cbf check` 新增「契约一致」规则（10 项 → 11 项）：文本级比对 `types/endpoints.json` 与配置派生结果 |
| 构建导出 | `build-functions.mjs` 改为 `export async function buildAll({ silent })` + main guard；直接执行脚本行为不变 |
| CLI 内联 | `cbf build` 直接 import 并调用 `buildAll({ silent: ctx.json })`，删除一层子进程 |
| 日志通道 | `buildAll` 与 `generateActionManifest` 接受 `log` 注入；`--json` 下进度写 stderr，stdout 只留结果对象 |

**验证**

| 检查项 | 结果 |
|---|---|
| 直接执行 `node scripts/build/build-functions.mjs` | 与改造前输出一致，3 函数构建完成 |
| `cbf build` | 通过，`cloudbaserc.json` 含 3 个函数 |
| `cbf build --json` | stdout 仅 `{"command":"build","ok":true,...,"data":{...}}`，无进度污染 |
| 产物指纹 | `EADD6848…` / `8364EAE3…` / `4197A0E2…`，与批次 9 一致 |
| `cbf check` | 11 项 0 问题 |
| 负向验证 | 把 `health` 的 `timeout` 改为 30 而不重跑 `cbf types` → 门禁失败（1 处问题，退出码 4）；改回后恢复通过 |
| `tsc` / `eslint` / 单测 | 0 错误 / 0 错误 / 240 用例全通过 |
| `cbf verify` | 3 函数 0 失败 |

**未做（批次 11）**：`verify` / `check` / `deploy` 内联；`cbf init`（依赖框架可发布）；`cbf route`（依赖 test 环境实测）；
CI 中增加「`cbf types` 后 `git diff --exit-code`」作为第二道漂移防线。

### 批次 11 — 2026-12-03：部署预演（阶段 3-F）

**范围与目标**：让 `cbf deploy --dry-run` 真正可用（此前显式拒绝），作为防误部署的第一道闸；
预演不做任何云端查询与上传，因此无需登录即可在本地核对命令与产物形态。

**完成事项**

| 项 | 结果 |
|---|---|
| 脚本支持 | `deploy-functions.mjs` 新增 `--dry-run`：逐函数打印 `tcb fn deploy ...`、`cwd`、产物形态，并标注「首次创建时追加 `--httpFn --path`」 |
| 无云端依赖 | 预演分支在 `listGatewayRoutes` / `functionExists` 之前返回，不触发任何云端调用 |
| CLI 透传 | `cbf deploy --dry-run` 先构建并自检，再把 `--dry-run` 传给脚本；终态文案区分「部署预演完成（未上传任何文件）」与「部署完成」 |
| 凭据脱敏 | 预演中的环境 ID 只回显前 8 位（原实现打印完整值，属信息泄露） |

**验证**

| 检查项 | 结果 |
|---|---|
| `cbf deploy --dry-run` | 输出 3 条部署命令：`cloudbase`（Event）、`health` / `wechat`（Web，含首次创建提示） |
| 登录态 | 未登录执行成功，证明预演无云端调用 |
| 脱敏 | 网关行显示 `-e baiwanyi…`，不再输出完整 envId |
| `tsc` / `eslint` / 单测 / `cbf check` / `cbf verify` | 0 / 0 / 240 全通过 / 11 项 0 问题 / 3 函数 0 失败 |

**未做（批次 12）**：`verify` / `check` 内联（`--json` 输出改为结构化）；`cbf init`（依赖框架可发布）；
`cbf route`（依赖 test 环境实测）；CI 中加 `cbf types && git diff --exit-code`。

### 批次 12 — 2026-12-03：verify / check 内联与单一结果对象（阶段 3-G）

**范围与目标**：把 `verify` / `check` 从「spawn 脚本 + 捕获 stdout」改为「import 导出的函数」，
使 `--json` 的明细真正结构化；同时修正失败路径输出两个结果对象的契约缺陷。

**完成事项**

| 项 | 结果 |
|---|---|
| 自检导出 | `verify-bundle.mjs` 的 `verifyBundles({ allowEmptyEnvId, log })` 返回 `{ passed, failed, functions }`，逐函数含 `checks` |
| 门禁导出 | `check-standards.mjs` 新增 `runStandards({ log })`，返回 `{ passed, failed, rules: [{ label, problems }] }`；入口改为 main guard |
| 日志注入 | 两个脚本的 `console.log` 改为注入的 `log`；直接执行时默认 `console.log`，行为不变 |
| CLI 内联 | `cbf verify` / `cbf check` 直接 import 调用；JSON 模式传静默 `log`，明细进 `data` |
| 单一结果对象 | `CliError` 增加 `details`；失败时**不再在命令内 emit**，由入口统一输出一个对象（`data` + `error`） |
| deploy 同步 | 失败分支改为抛 `CliError(details)`，成功分支才 emit |

**验证**

| 检查项 | 结果 |
|---|---|
| 直接执行两个脚本 | 输出与退出码与改造前一致（`3 个函数，失败 0 项` / `11 项规则，问题 0 处`） |
| `cbf check` / `cbf verify`（非 JSON） | 逐项 ✔、汇总行、成功提示与改造前一致 |
| `cbf check --json` 成功 | stdout **1 行**，`data.rules` 含 11 条规则的 `problems` |
| `cbf verify --json` 成功 | stdout **1 行**，`data.functions[].checks` 含逐项 `passed` / `detail` |
| `cbf check --json` 失败（改配置不重生成契约） | stdout **1 行**，`data` 含失败明细 + `error.code=E_CHECK`，退出码 4 |
| `tsc` / `eslint` / 单测 | 0 / 0 / 240 全通过 |
| `cbf check` / `cbf verify` 恢复后 | 通过（11 项 0 问题 / 3 函数 0 失败） |

**本轮修复**：初版把 `emit` 留在失败分支，导致入口 `catch` 又 emit 一次——`--json` 下 stdout 出现两个对象，破坏「只输出一个结果对象」的契约。改为由 `CliError.details` 携带明细、入口统一输出。

**未做（批次 13）**：`cbf init`（依赖框架可发布）、`cbf route`（依赖 test 环境实测）、CI 中加 `cbf types && git diff --exit-code`。

### 批次 13 — 2026-12-03：体积基线门禁（阶段 3-H）

**范围与目标**：把 §12.2 的体积回归门禁落成命令——`buildAll` 产出逐函数体积，`cbf build --report`
与 `baseline.json` 对比，超过 110% 告警、超过 130% 阻断。

**完成事项**

| 项 | 结果 |
|---|---|
| 体积采集 | `buildAll` 返回 `functions: [{ name, indexBytes, indexGzipBytes, serverBytes, serverGzipBytes }]`（gzip 为准，原始体积随 minify 版本漂移） |
| 基线读写 | 新增 `packages/cli/src/lib/size-report.mjs`：`readBaseline` / `writeBaseline` / `compareSizes` / `renderReport` |
| 命令参数 | `cbf build --report` 输出对比表；`--update-baseline` 重建基线；`--fail-on-budget` 在超 130% 时以 `E_BUILD`(5) 退出 |
| 基线入库 | 生成 `cloudbase/baseline.json`（3 函数 / 5 项指标：cloudbase index、health index+server、wechat index+server） |

**验证**

| 检查项 | 结果 |
|---|---|
| 无基线时 `--report` | 提示「执行 cbf build --update-baseline 建立基线」，不阻断（exit 0） |
| `--update-baseline` | 生成 `baseline.json`，含 23959 / 5125+5663 / 88856+89559 字节 |
| `--report --fail-on-budget`（自对比） | 5 项全 `+0.0%`，超预算 0 项，exit 0 |
| 负向（把 health index 基线改为 3000） | `✖ health index 2.9 KiB → 5.0 KiB +70.8%`，超预算 1 项，**exit 5** |
| 恢复基线 | 0 项，exit 0 |
| `tsc` / `eslint` / 单测 / `cbf check` | 0 / 0 / 240 全通过 / 11 项 0 问题 |

**未做（批次 14）**：`cbf init`（依赖框架可发布）、`cbf route`（依赖 tcb 登录态与 test 环境）、CI 中加 `cbf types && git diff --exit-code` 与 `cbf build --report --fail-on-budget`。

### 批次 14 — 2026-12-03：本地冒烟与调试请求日志（阶段 3-I）

**范围与目标**：补 `cbf smoke`（无需部署、无需登录的进程内冒烟）与 `cbf dev` 的逐请求日志，
让「改完立刻知道对不对」不依赖云端。

**完成事项**

| 项 | 结果 |
|---|---|
| 函数清单复用 | 新增 `packages/cli/src/lib/functions.mjs`：`dev` 与 `smoke` 共用，且统一过滤「目录存在但无 `index.ts`」的情况 |
| 冒烟命令 | 新增 `packages/cli/src/commands/smoke.mjs`：逐函数构造探针事件（http 打挂载路径、event 打根路径）→ 进程内调用 → 校验状态码未 5xx、五项安全响应头、六字段包络 |
| 判定口径 | **4xx 视为通过**：鉴权失败、路由不存在都是正常的服务响应；只有 5xx、缺头、缺包络字段才算失败 |
| 调试日志 | `cbf dev` 每次请求打印 `[dev] GET /health → health 200（3ms）`；未匹配与适配层异常各有一条独立日志 |
| 规范排除 | `eslint.config.mjs` 的 `globalIgnores` 增加 `.cbf/**`（本地调试临时打包目录曾被 lint 扫到并报解析错误） |

**验证**

| 检查项 | 结果 |
|---|---|
| `cbf smoke --only health` | `✔ health http GET /health → 200`，exit 0 |
| 冒烟判定逻辑 | 包络六字段与五项安全头均通过校验（health 实际响应） |
| `cbf dev` 请求日志 | 逐请求一行，含未匹配（404）与适配层异常（500）分支 |
| `tsc` / `eslint` / 单测 / `cbf check` | 0 / 0 / 240 全通过 / 11 项 0 问题 |
| `cbf smoke`（全量 3 函数） | `✔ cloudbase event GET / → 401`、`✔ health http GET /health → 200`、`✔ wechat http GET /wechat → 404`，全部通过，exit 0 |

**未做（批次 15）**：`cbf init`（依赖框架可发布）、`cbf route`（依赖 tcb 登录态与 test 环境）、
CI 中加 `cbf types && git diff --exit-code`、`cbf build --report --fail-on-budget` 与 `cbf smoke` 三道门禁。

### 批次 18 — 2026-12-03：默认函数同步与拆分决策（阶段 4-A）

**范围与目标**：为「`cloudbase/` 整体抽出为独立仓库、`cloudfunctions/` 作为框架默认函数」做准备——
先落地函数的同步策略与 `cbf sync`，使消费方可以按需拉取框架自带函数。

**决策（已定）**

- 拆分单位是**整个 `cloudbase/`**（框架 + 业务一起走），不是只抽 `packages/`。
- 新仓库布局为 `cloudbase/` 与 `__tests__/cloudbase/` 平级，**相对路径零改动**（vitest 的 `root: '..'`、
  测试里的 `../../../cloudbase/...`、tsconfig 的 `../__tests__/cloudbase/**` 全部保持原样）。
- `cloudfunctions/` 作为框架默认函数：`health` 为 `required`（必选），`cloudbase` / `wechat` 为 `optional`（按需）。

**完成事项**

| 项 | 结果 |
|---|---|
| 同步策略字段 | `function.config.ts` 新增 `sync: 'required' \| 'optional'`（缺省 `optional`）；`health` = required，`cloudbase` / `wechat` = optional |
| 校验与归一 | `function-config.mjs` 校验取值并归一到统一结构；`function-contract.mjs` 的契约增加 `sync`，`types/endpoints.json` 重新生成 |
| 类型声明 | `packages/cli/src/config.ts` 的 `FunctionConfig` 增加 `sync` 可选字段 |
| 同步命令 | 新增 `cbf sync`：`--list` 列策略、`--to` 指定目标、`--functions` 选 optional、`--force` 覆盖已存在；`required` 始终同步；复制时跳过 `node_modules` / `.git` / `dist` |

**验证**

| 检查项 | 结果 |
|---|---|
| `cbf sync --list` | `required health（必选）`、`optional cloudbase（可选）`、`optional wechat（可选）` |
| `cbf sync --to <临时目录> --functions wechat` | `✔ health 已同步`、`✔ wechat 已同步`、`- cloudbase 未选中`；两函数的五件套完整 |
| `cbf types` / `cbf check` | 契约含 `sync`；13 项 0 问题 |
| `tsc` / `eslint` / 单测 | 0 / 0 / 241 全通过 |

**未做（批次 19）**：执行仓库拆分。需确认新仓库路径、是否保留 git 历史（`git filter-repo`）、是否推送到远程。

### 批次 15 — 2026-12-03：脚本入口一致性门禁（阶段 3-J）

**范围与目标**：把 §12.7 实现约束第 5 条落成规则——`build` / `deploy` / `verify:bundle` / `check:standards`
必须经 `cbf` 执行，防止绕过统一退出码、`--json` 契约与失败时的脱敏输出。

**完成事项**

| 项 | 结果 |
|---|---|
| 新增规则 | `check-standards.mjs` 增加「脚本入口」：四个关键脚本的命令必须包含 `packages/cli/src/index.mjs`（11 项 → 12 项） |
| 缺失即失败 | 脚本项缺失也计入问题（防止删掉脚本后 CI 静默跳过） |
| lint 修正 | `let scripts = {}` 的初始值未被使用（`no-useless-assignment`），改为 `let scripts` |

**验证**

| 检查项 | 结果 |
|---|---|
| 一致状态 `cbf check` | 12 项 0 问题，exit 0 |
| 负向（`build` 改回 `node scripts/build/build-functions.mjs`） | `✖ 脚本入口`「脚本 build 未经 cbf 执行」，1 处问题，**exit 4** |
| 恢复后 | 12 项 0 问题，exit 0 |
| `tsc` / `eslint` / 单测 | 0 / 0 / 240 全通过 |

**说明**：`prepare:env`、`template`、`test:coverage` 仍直连脚本，未纳入规则——它们分别是构建内部步骤、
待迁移的旧入口与覆盖率合并工具，强行纳入会产生误报。规则只覆盖"已有 cbf 等价命令且绕过会破坏契约"的四个脚本。

### 批次 16 — 2026-12-03：CLI 边界门禁（阶段 3-K）

**范围与目标**：防止工具链与业务代码耦死——`cbf check` 增加「CLI 边界」，`packages/cli` 不得 import
`cloudfunctions/**`，否则换项目复用必然失败。

**完成事项**

| 项 | 结果 |
|---|---|
| 文件收集通用化 | `listSourceFiles` 增加 `extensions` 参数（CLI 主体是 `.mjs`，原实现只收 `.ts`） |
| 新增规则 | 「CLI 边界」：`packages/cli/src` 内出现 `from '...cloudfunctions/...'` 或 `import('...cloudfunctions/...')` 即失败（12 项 → 13 项） |
| 文档校准 | §6 / §10 的规则数同步为 13 条 |

**验证**

| 检查项 | 结果 |
|---|---|
| 一致状态 `cbf check` | 13 项 0 问题，exit 0 |
| 负向（在 `cli/lib/functions.mjs` 临时加 `import('../../../cloudfunctions/health/index.ts')`） | `✖ CLI 边界`「packages\cli\src\lib\functions.mjs：CLI 不得引用 cloudfunctions」，1 处问题，**exit 4** |
| 清理验证代码后 | 13 项 0 问题，exit 0 |
| `tsc` / `eslint` / 单测 | 0 / 0 / 240 全通过 |

**关于 §6 P1 中间件的结论**：`idempotency` / `rateLimit` / `timeout` / 轻量 schema / 日志脱敏在当前代码库
**没有真实的挂载点与验证场景**（3 个函数的耗时远低于平台上限、业务层已自带幂等键、日志本身是白名单构造），
按"不写非需求代码"的既有约定暂不实现；待出现真实需求时再加，并同步补契约测试。

### 批次 17 — 2026-12-03：命令级帮助与文档去漂移（阶段 3-L）

**范围与目标**：让 `cbf <命令> --help` 只打印用法而不执行命令（此前会先打印全局帮助，无法查看单个命令的参数）；
同时消除文档里写死的规则条数，避免每加一条规则就要改多处。

**完成事项**

| 项 | 结果 |
|---|---|
| 命令级帮助 | `COMMANDS` 每项增加 `usage` 字段（与 `summary` 就近维护）；`cbf <命令> --help` 打印 `cbf <命令> — <摘要>` + 用法，**不执行命令** |
| 未知命令回退 | `cbf <未知> --help` 打印全局帮助（不是报错），便于拼错时自查 |
| 文档去漂移 | §6 / §10 的「13 条」改为「规则清单见 `RULES`」，后续增删规则不再需要改文档 |
| 新增测试 | `cli.test.ts` 增加「命令级 `--help` 只打印用法，不执行命令」 |

**验证**

| 检查项 | 结果 |
|---|---|
| `cbf build --help` | 输出 `用法：cbf build [--report] ...`，exit 0，**未触发构建**（无 `[build]` 日志） |
| `cbf dev --help` | 输出用法，未启动网关 |
| `cbf --help` / `cbf nope --help` | 均输出全局帮助，exit 0 |
| `eslint` / `tsc` / 单测 | 0 / 0 / 241 全通过（新增 1 项） |
| `cbf check` | 13 项 0 问题 |

**未做（批次 16）**：`cbf init`、`cbf route`、CI 三道门禁；§6 P1 的中间件能力（idempotency / rateLimit / timeout / 轻量 schema / 日志脱敏）。

### 补充 — 2026-12-04：统一函数改为 Web 形态

**背景**：`cloudbase` 此前为 Event 形态，`SCF_ROUTE_BINDINGS = {}` 使根配置 `gateway.routes` 为空；
部署脚本只给带 `scf_bootstrap` 的 Web 函数建路由，导致 `/cloudbase` 网关路由从未建立，
客户端请求落到非包络响应并报「云开发服务器响应结构异常」。

**变更**：
- `cloudfunctions/cloudbase/function.config.ts`：`triggers` 改为 `{ type: 'http', path: '/cloudbase' }`。
- `scripts/build/build-functions.mjs`：删除 `SCF_ROUTE_BINDINGS` 与 `gatewayRoutes`，根配置不再声明 `gateway.routes`。
- `scripts/build/lib/env-config.mjs`：`buildRootConfig` 移除 `gatewayRoutes` 参数与输出。
- `scripts/deploy/deploy-functions.mjs`：删除 `deployGateway`，部署结果只按逐函数路由校正判定。
- 配对码签发从 `tcb fn invoke` 改为 `POST /cloudbase`（body 带服务端 API Key 凭据），由插件侧接入。

**影响**：上文批次 7/11/14 中标注 `cloudbase` 为 Event 的记录为当时状态；当前三个函数均为 Web 形态。

**验证**
| 检查项 | 结果 |
|---|---|
| `typecheck` / `lint` / 单元测试 | 通过（16 文件 / 241 用例） |
| `cbf types` + `check:standards` | 通过（13 项 0 问题） |
| 消费端 `cbf build` | 三函数均产出 `server.js` + `scf_bootstrap` |
| `cbf verify` | 3 函数 0 失败 |
| `cbf smoke --only cloudbase` | 通过（GET `/cloudbase` → 404 包络） |
| 线上 `routes list` | 三条均 `WEB_SCF` + `$LATEST` + 路径透传 |
| 线上设备端点只读请求 | `401` / `ok=false` / `requestId` 存在 / `AUTH_INVALID` |
