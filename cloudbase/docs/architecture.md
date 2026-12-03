# 架构与云函数规范

本目录是**独立 Node 包**，不纳入根 `pnpm-workspace.yaml`，云函数依赖不会污染插件依赖树。
本文说明目录结构、分层边界，以及新增/维护云函数时必须遵守的规范。

## 目录结构

```
cloudbase/
├── cloudfunctions/               # 各云函数（目录约定与新增步骤见下文「云函数规范」）
│   ├── wechat/                   # 业务函数：index.ts + types.ts + lib/*.ts（17 个模块）
│   ├── health/                   # 健康检查：index.ts + function.config.ts（http 触发生成 Web 入口）
│   └── cloudbase/                # 统一函数：设备鉴权、配对码签发、云开发信息（Web 形态 + 单条 WEB_SCF 路由）
├── packages/runtime/src/         # 可复用运行时包（源码模块，构建时内联进各函数）
│   ├── middleware/               # 共享层：事件归一、响应出口、守卫链、安全原语、缓存
│   │   └── device/               # 设备鉴权域：配对、会话、验签、动作授权
│   └── shared/                   # 对外契约层：响应包络、错误归一、结构化请求日志
├── skills/cloudfunctions/         # 云函数模板技能：SKILL.md + templates/（registry.json 与模板本体）
├── dist/                         # 部署产物：<函数名>/{index.js,package.json,cloudbaserc.json,node_modules}，不入版本库
└── scripts/                      # 脚本按功能分组
    ├── build/                    # .env 准备、esbuild 打包、产物自检；内部模块在 build/lib/
    ├── deploy/                   # 逐函数部署（复用 build 的产物自检）
    ├── gate/                     # 规范自检、覆盖率合并
    ├── template/                 # 模板注册表校验与脚手架
    └── ops/                      # 人工运维脚本（运维本机运行，以服务端密据直连数据库）

__tests__/cloudbase/              # 云函数测试统一放在根测试目录下
├── unit/                         # 单元测试（不连库、不加载真实 SDK）
├── integration/                  # 集成测试（连测试 envId + 本地 mock 上游）
└── stubs/                        # 单元测试用的 SDK 桩
```

## 分层边界

`packages/runtime/src/middleware/` 承载共享 HTTP 传输能力与设备鉴权域（`packages/runtime/src/middleware/device/`，只做配对、会话、
验签与授权，不感知具体业务），`packages/runtime/src/shared/` 只做跨函数共用能力（包络形状、错误归一、结构化日志、
契约版本、平台配置探针，无 I/O）。两者都不读取环境变量，业务规则与配置解析留在各函数的 `lib/`。
函数之间不得相互引用。

> 测试放在根 `__tests__/` 是为了全仓只有一处测试入口；但云函数测试的运行环境与宿主不同
> （需要 `@cloudbase/js-sdk` 的桩、集成测试需串行），因此仍由 `cloudbase/vitest*.config.mts`
> 独立运行，根 `vitest.config.mts` 与根 `tsconfig.json` 都排除了 `__tests__/cloudbase/**`。

`packages/runtime/src/middleware/` 是云函数共用的源码模块（HTTP 层入口工厂、请求解析、统一响应、守卫链，以及子目录
`device/` 的设备鉴权能力），接入方式、选项与依赖说明见 [`../packages/runtime/src/middleware/README.md`](../packages/runtime/src/middleware/README.md)；安全能力的分层边界、
已落地项与待补强项见 [`middleware-security.md`](./middleware-security.md)。

## 云函数规范

每个函数是一个独立子目录，**必须包含 `index.ts` 作为事件入口**，由 `scripts/build/build-functions.mjs`
统一打包为 `dist/<函数名>/` 并逐个部署；新增函数的完整步骤见本节末尾的 checklist。

### 现有函数

| 目录 | 形态 | 职责 | 依赖 |
|------|------|------|------|
| `wechat/` | HTTP（Web 函数） | 公众号 API 中转：12 个平台端点 + 57 个业务动作（`/v1/invoke` 单入口） | 数据库、微信上游、device-auth |
| `health/` | HTTP（Web 函数） | 独立健康检查：`GET /health`，报存活、配置就绪与契约版本 | 无数据库，不引用其它函数 |
| `cloudbase/` | HTTP（Web 函数，`/cloudbase` 单条 WEB_SCF 路由、路径透传；配对码签发由 CLI 经根路径 POST body 提交 `action=pairingCode.issue`） | 统一入口：`/cloudbase/device/auth.*` 设备鉴权、`GET /cloudbase/info` 用量查询、`action: pairingCode.issue` 签发配对码 | 数据库、TCB 管理 API、device-auth |

模板不在本目录：`skills/cloudfunctions/templates/<模板 id>/` 存放模板本体，`skills/cloudfunctions/templates/registry.json` 是注册表，
统一由 `scripts/template/template.mjs` 生成与校验（见下文「模板管理」与 [`../skills/cloudfunctions/SKILL.md`](../skills/cloudfunctions/SKILL.md)）。

### 三层边界

新增代码前先判断它属于哪一层，跨层放置会导致部署包膨胀或循环依赖：

| 层 | 位置 | 放什么 | 不放什么 |
|----|------|--------|----------|
| 共享能力层 | `packages/runtime/src/middleware/`（顶层） | 事件归一、请求解析、统一响应头、守卫链、安全原语 | 业务包络、业务错误码、任何 `process.env` 读取 |
| 对外契约层 | `packages/runtime/src/shared/` | 六字段包络、错误归一器、结构化日志、契约版本、平台配置探针、构建期动作数量快照 | 业务规则、I/O、配置解析 |
| 设备鉴权层 | `packages/runtime/src/middleware/device/` | 配对码、设备凭据、会话轮换、签名验签、会话授权 | 具体业务动作、环境变量读取、函数间引用 |
| 函数自身 | `cloudfunctions/<函数名>/` | 配置解析（唯一读 env 的地方）、存储访问、业务规则、动作表 | 重复实现中间件已有的能力 |

`packages/runtime/src/middleware` 与 `packages/runtime/src/shared` **不得反向 import 任何函数模块**；**函数之间不得相互引用**——需要跨函数
共用的传输与鉴权能力放进 `packages/runtime/src/middleware/`，纯契约放进 `packages/runtime/src/shared/`（契约版本 `packages/runtime/src/shared/contract.ts`、
通用环境探针 `packages/runtime/src/shared/env-probe.ts`）；确实无法共享的字段直接从响应里移除。该约束由 `check:standards`
的「函数间隔离」项自动校验。

**跨函数共享用构建期快照**：需要其它函数的数据（如 `wechat` 的动作数量）不通过 import 共享，而是由
`build-functions.mjs` 在构建期读取源表后生成 `packages/wechat-auth/src/action-manifest.ts`，**只导出动作数量**（清单本身
由 `wechat` 的 `/v1/actions` 在运行期提供，不进快照）；快照随每次构建重写，动作表源表缺失时跳过生成并输出警告、
保留旧快照值；提交前须确认生成结果已入库（当前无 CI 自动校验，需人工比对 `git diff`）。

### 命名规范

- 目录名：小写单词，与对外路径一致（`wechat` → `/wechat`）；下划线开头保留给模板与草稿。
- 入口文件固定 `index.ts`（导出 `main`），部署参数与环境变量固定在 `function.config.ts`。
  HTTP 直连入口（`server.js`）与启动脚本（`scf_bootstrap`）由构建期按 `triggers` 中的 http 触发自动生成，
  不再手工维护：生成内容为 `startHttpServer(main)` 与 `set -euo pipefail` + `export PORT=9000` +
  `cd "$(dirname "$0")"` + `exec node server.js`（`exec` 让 SIGTERM 直达 node，日志批量刷出才有机会完成）。
- 业务模块放 `lib/`，文件名 camelCase（`ipPolicy.ts`、`upstreamErrorCodes.ts`）。
- 动作名：点分小写，接口名含下划线时保留原样（`datacube.getusersummary`、`material.add_material`）。
- 类型：接口 `PascalCase` 不加 `I` 前缀；常量 `UPPER_SNAKE_CASE`。

### 输入输出契约

所有函数对外返回**六字段包络**，字段恒定、不得增删：

```ts
interface Envelope<TData, TCode extends string> {
    ok: boolean
    requestId: string          // 贯穿响应、日志与落库记录，排障唯一线索
    action: string | null      // 业务入口填动作名，其余为 null
    data: TData                // 成功时非空
    error: EnvelopeError<TCode> | null
    meta: { attempts: number; durationMs: number }
}
```

一律用 `packages/runtime/src/shared/envelope.ts` 的 `okEnvelope` / `failEnvelope` / `internalEnvelope` 构造，禁止手写响应对象。
请求侧由 `packages/runtime/src/middleware` 统一归一为 `CloudFunctionRequest`（方法、路径、头、query、body 字节数与摘要、来源 IP）。

### 错误处理

1. 归一入口唯一：`createHttpFunction` 的 `normalizeError`，用 `createEnvelopeNormalizer` 包装，保证**永不抛出**
   （否则平台会返回非包络的 500）。
2. 分层语义：解析层抛 `HttpInputError`（400/405 语义）；业务层抛自带错误类型，由 `mapError` 映射为业务错误码
   与 HTTP 状态；一切未识别异常走 `internalEnvelope`（`INTERNAL_ERROR`）。
3. 文案中文、不泄露内部细节：不返回堆栈、上游英文 `errmsg`、密钥或环境 ID。
4. 上游业务错误走 HTTP 200 + `ok:false`（`meta` 保留尝试次数）；仅传输/准入层失败用 4xx/5xx。

### 日志

- 轻量函数：`packages/runtime/src/shared/request-log.ts` 的 `createConsoleRequestLogger('<scope>')`，在 `onCompleted` 输出单行 JSON，
  字段固定 `requestId / status / ok / durationMs / errorCode`。
- 需要审计与批量落库的函数自行实现（见 `cloudfunctions/wechat/lib/logger.ts`），规则是**先入队后批量刷出**，
  落在响应之后，不增加请求延迟。
- 文本统一经 `sanitizeText` 脱敏截断；**禁止**写入请求体、请求头、令牌、AppSecret、环境变量取值与完整 IP 名单。

### 新增函数 checklist

- [ ] `pnpm --dir cloudbase run template scaffold <函数名>` 生成目录（自动改写 `name`、`PATH_PREFIX` 与日志 scope）
- [ ] 在 `cloudbase/tsconfig.json` 的 `include` 加入新函数目录
- [ ] 配置读取收敛到 `lib/config.ts`，入口不直接读 `process.env`
- [ ] 在 `function.config.ts` 的 `envKeys` 显式声明该函数读取的环境变量（不需要时写 `[]`），否则构建失败
- [ ] 响应全部经 `okEnvelope` / `failEnvelope` / `internalEnvelope` 构造
- [ ] `normalizeError` 用 `createEnvelopeNormalizer` 包装并确认不会抛
- [ ] 在 `onCompleted` 记录请求日志（轻量用 console，重型用批量落库）
- [ ] `pnpm --dir cloudbase run check:standards` 通过（9 项规则，见 [`operations.md`](./operations.md)）
- [ ] 补单测，`test` / `typecheck` / `lint` 全绿
- [ ] `build` 后 `node scripts/build/verify-bundle.mjs` 通过
- [ ] 本函数目录下的 `README.md` 写明接口、配置项与限制

### 模板管理

模板本体在 `skills/cloudfunctions/templates/<模板 id>/`，元数据登记在 `skills/cloudfunctions/templates/registry.json`，由 `scripts/template/template.mjs` 统一读写：

```bash
pnpm --dir cloudbase run template list                    # 列出模板（id / 触发方式 / 来源）
pnpm --dir cloudbase run template show event-function     # 输出完整元数据
pnpm --dir cloudbase run template scaffold image-proxy    # 按模板生成新函数（自动改名）
pnpm --dir cloudbase run template validate                # 校验注册表与磁盘一致性
pnpm --dir cloudbase run template add my-template         # 注册新模板
pnpm --dir cloudbase run template remove my-template      # 取消注册（--delete-files 连目录删除）
```

每个模板在注册表里必须声明六类信息：`trigger`（触发方式）、`params`（入参）、`returns`（返回值）、
`dependencies`（依赖）、`errorHandling`（错误处理）、`logging`（日志），缺一即 `template validate` 失败。
`check:standards` 的「模板注册表」与「模板规范」两项将它纳入 CI。完整规范与调用示例见
[`../skills/cloudfunctions/SKILL.md`](../skills/cloudfunctions/SKILL.md)。
