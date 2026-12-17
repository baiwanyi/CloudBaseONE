# CloudBaseONE

腾讯云开发云函数框架：把中间件接线、事件适配、响应包络、错误归一、打包、产物自检与部署收敛为 `cbf` 命令链。开发者主要维护 `cloudfunctions/` 下的函数目录与配置，框架自带函数随包分发、不再复制。

## 目录

```
cloudbaseone/
├── packages/
│   ├── runtime/src/       # 零依赖运行时（编排层 + 中间件 + 定时调度 + 跨函数契约），构建时内联
│   ├── device-auth/src/   # 设备鉴权域（配对、会话、验签、授权）
│   ├── wechat-mp/src/     # 微信公众号协议与接口能力
│   ├── wechat-mini/src/   # 微信小程序接口能力与 access_token 管理
│   ├── admin-api/src/     # CloudBase 管理 API 调用与云开发用量聚合
│   ├── ai/src/            # AI 封装（文本/JSON/流式、主备回退、错误归一、模型预检）
│   └── cli/               # cbf 命令行
├── sdk/                   # 薄封装 SDK（主入口 + Node 专用 PG 入口）
├── cloudfunctions/        # 框架自带函数：health（必选）、cloudbase（可选）
├── scripts/               # 构建、部署、门禁、模板脚本
├── skills/                # 云函数模板技能：注册表与脚手架
├── types/                 # 端点契约（由 cbf types 生成）
├── docs/                  # 架构、部署、安全与决策文档
└── __tests__/             # 单元 / 集成测试、桩与测试向量
```

## 快速开始

```bash
pnpm install
cp .env.example .env              # 填写 CLOUDBASE_ENV_ID / REGION / APIKEY / MASTER_KEY
pnpm run typecheck
pnpm run test
pnpm run check:standards
pnpm run build
pnpm run cbf smoke --only health  # 本地冒烟，无需部署
pnpm run deploy
```

> pnpm 12 首次安装可能提示 `ERR_PNPM_IGNORED_BUILDS`（esbuild 的 postinstall 被拦）。`pnpm-workspace.yaml` 已同时声明 `allowBuilds`（pnpm 11）与 `onlyBuiltDependencies`（pnpm 12）；若仍报错，执行一次 `pnpm approve-builds` 选择 esbuild 即可。

---

## 一、建立一个云函数

每个函数目录是「配置 + 入口 + 依赖 + 类型配置 + 说明」五件套。以 `health` 为例：

```
cloudfunctions/health/
├── function.config.ts   # 唯一部署配置源
├── index.ts             # 事件入口，导出 main
├── lib/                 # 函数私有逻辑
├── package.json
├── tsconfig.json
└── README.md
```

### 1. 用脚手架创建

```bash
pnpm run cbf template scaffold myfn --template event-function
pnpm run cbf template list          # 查看可用模板
```

模板注册表与校验见 [`scripts/template/template.mjs`](scripts/template/template.mjs)。

### 2. 编写 `function.config.ts`

部署参数与环境变量声明都在这里，名称必须与目录名一致：

```ts
import { defineFunctionConfig } from '../../packages/cli/src/config'

export default defineFunctionConfig({
    name: 'health',
    timeout: 60,
    memorySize: 1024,
    runtime: 'Nodejs24.11',
    triggers: [{ type: 'http', path: '/health' }],
    envKeys: [],                                  // 必填变量
    optionalEnvKeys: ['CLOUDBASE_MASTER_KEY'],     // 可缺省变量
    sync: 'required',
})
```

声明 http 触发即成为 Web 函数，构建期自动生成 `server.js` 与 `scf_bootstrap`，无需手写入口文件。`sync` 决定消费端选择策略：`required` 始终构建，`optional` 需列入 `CLOUDBASE_FUNCTIONS`。

配置字段与规则见 [`packages/cli/src/config.ts`](packages/cli/src/config.ts)。

### 3. 编写入口 `index.ts`

用运行时包提供的 `defineFunction` 声明路由，业务只负责 handler、作用域、错误归一与完成日志；事件解析、守卫链、响应渲染与六字段包络由框架统一处理：

```ts
import { defineFunction } from '../../packages/runtime/src/core'
import { createBaseScope, type DispatchResult } from '../../packages/runtime/src/middleware'

export const main = defineFunction<Scope, Payload>({
    createScope: createBaseScope,
    normalizeError: myNormalizer,
    routes: [
        {
            method: 'GET',
            path: '/health',
            handler: (ctx): DispatchResult<Payload> => buildOk(ctx.scope),
        },
    ],
    onMiss: (ctx, miss) => buildMiss(ctx.scope, miss.status, miss.allowed),
    onCompleted: ({ scope, result, method, path }) => logRequest({ scope, result, method, path }),
})
```

真实实现参考 [`cloudfunctions/health/index.ts`](cloudfunctions/health/index.ts)（最简单的单路由函数）与 [`cloudfunctions/cloudbase/index.ts`](cloudfunctions/cloudbase/index.ts)（多路由 + 设备鉴权完整示例）。

运行时能力（入口工厂、路由、中间件、安全原语、缓存、限流、幂等、配额、熔断）的完整 API 见 [`packages/runtime/README.md`](packages/runtime/README.md)。

### 4. 本地开发与验证

```bash
pnpm run cbf dev --only health --port 3000 -w   # 多函数网关，热重载
pnpm run cbf invoke health --event '{"httpMethod":"GET","path":"/health"}'
pnpm run cbf smoke --only health                # 进程内冒烟，检查安全头与包络
```

`dev` 按 `function.config.ts` 的 http 触发转发；端口占用自动顺延。`invoke` 直接调用 Event 形态函数。`smoke` 只把 5xx、缺安全头、六字段包络缺失判为失败。三者都不需要网络与登录，但会注入 `.env`。

### 5. 构建与部署

```bash
pnpm run build                    # 构建全部函数产物
pnpm run verify:bundle            # 产物结构、依赖、可加载性自检
pnpm run check:standards          # 规范门禁
pnpm run deploy                   # 需先 tcb login
pnpm run cbf deploy --dry-run     # 仅预览，不构建不上传
```

产物写入 `.cloudbase/<函数名>/`，包含 `index.js`、`package.json`、`cloudbaserc.json`。构建期把 `.env` 展开后注入产物 banner；根配置生成在 `.cloudbase/` 下，不入库。

---

## 二、框架能力

| 能力 | 说明 | 文档 |
|---|---|---|
| `cbf` CLI | 本地网关、调用、冒烟、构建、校验、部署、定时触发器同步（仅云函数 V1/SCF 后端）、AI 模型预检、PG 迁移校验、模板、契约生成 | [`packages/cli/README.md`](packages/cli/README.md) |
| 运行时 | 入口编排、请求/响应归一、守卫管道、安全原语、实例缓存、分布式治理、定时事件归一与任务调度 | [`packages/runtime/README.md`](packages/runtime/README.md) |
| 设备鉴权 | 配对码、会话签发与轮换、签名验签、动作/账号授权、失败锁定 | [`packages/device-auth/README.md`](packages/device-auth/README.md) |
| 微信公众号 | 能力白名单、HTTP 客户端、协议加解密、被动回复与关键字匹配 | [`packages/wechat-mp/README.md`](packages/wechat-mp/README.md) |
| 微信小程序 | 能力白名单、固定官方域名客户端、错误归一、access_token 分布式刷新、回调通用协议、开放接口业务方法 | [`packages/wechat-mini/README.md`](packages/wechat-mini/README.md) |
| 管理面 API | TCB 管理 API 签名调用、环境/套餐/资源点用量聚合、缓存与熔断降级 | [`packages/admin-api/README.md`](packages/admin-api/README.md) |
| AI 封装 | 官方 `app.ai()` 之上的文本/JSON/流式生成、主备模型回退、错误归一与模型可用性预检 | [`packages/ai/README.md`](packages/ai/README.md) |
| SDK | 官方 `@cloudbase/js-sdk` 薄封装，含数据库/云存储门面、Bucket 存储桶服务（签名 URL/删除/归属校验/孤儿清理） | [`sdk/README.md`](sdk/README.md) |
| PostgreSQL | Node 专用 PG 客户端、参数化 SQL 与命名空间持久化 Store（TTL/幂等/熔断/配额/锁定/令牌/限流） | [`docs/PostgreSQL.md`](docs/PostgreSQL.md) |

完整命令清单、参数与退出码见 CLI 文档；各包 API 的参数、返回值与用途见对应包文档。

---

## 三、配置与密钥

- 唯一配置来源：`.env`（不入库），键清单见 [`.env.example`](.env.example)。
- 构建期展开 `.env` 注入产物；不提供任何 `--token` / `--apikey` 命令行参数，凭据只从环境变量读取。
- `smoke --device` 需要 `CLOUDBASE_APIKEY` 与 `CLOUDBASE_GATEWAY_BASE`。
- `.env` 注入黑名单：`NODE_OPTIONS`、`NODE_PATH`、`PATH`、`CBF_ROOT`。

环境变量逐项说明与产物路径见 [`packages/cli/README.md`](packages/cli/README.md)，部署流程见 [`docs/deployment.md`](docs/deployment.md)。

---

## 四、消费端接入

通过 pnpm workspace 以 `workspace:*` 引用框架包，云函数源码不复制到消费端。在消费端根 `package.json` 转发脚本：

```json
{
    "scripts": {
        "cloudbase:sync": "pnpm --dir cloudbase exec cbf sync --list",
        "cloudbase:build": "pnpm --dir cloudbase exec cbf build",
        "cloudbase:check": "pnpm --dir cloudbase exec cbf check",
        "cloudbase:deploy": "pnpm --dir cloudbase exec cbf deploy"
    }
}
```

| 脚本 | 作用 |
|---|---|
| `cloudbase:sync` | 只读列出框架自带函数及策略，不复制文件 |
| `cloudbase:build` | 读取 `CLOUDBASE_FUNCTIONS` 白名单，`health` 始终构建；合并消费端 `cloudfunctions/`（为空忽略，同名中止） |
| `cloudbase:check` | 规范门禁，不写产物，失败非零退出 |
| `cloudbase:deploy` | 先 build 再逐函数部署（需 `tcb login`） |

典型顺序：`sync`（查可用函数）→ 在 `.env` 配置 `CLOUDBASE_FUNCTIONS` → `build` → `check` → `deploy`。

消费端目录：

```
consuming-app/
├── .env                       # 配置 + CLOUDBASE_FUNCTIONS 白名单
├── cloudfunctions/            # 消费端自建函数，为空则忽略
└── .cloudbase/                # 构建产物（不入库）
    ├── cloudbaserc.json
    └── <函数名>/
```

### 默认函数与选择策略

| 函数 | 策略 | 说明 |
|---|---|---|
| `health` | required | 健康检查，始终构建 |
| `cloudbase` | optional | 设备鉴权 + 配对码 + 云开发信息，需列入 `CLOUDBASE_FUNCTIONS` |
| `wechat` | optional | 微信公众号中转：多账号凭证、服务端 API 代理、消息与事件回调，需列入 `CLOUDBASE_FUNCTIONS` |

```env
CLOUDBASE_FUNCTIONS=cloudbase,wechat
```

留空时只构建 `health`，不会隐式全选。`pnpm run cbf sync --list` 可查看框架自带函数。

---

## 五、测试与门禁

| 命令 | 用途 |
|---|---|
| `pnpm run typecheck` | TypeScript 类型检查 |
| `pnpm run lint` | ESLint 全仓检查 |
| `pnpm run test` | 单元测试 |
| `pnpm run test:integration` | 集成测试（需 `CLOUDBASE_TEST_ENV_ID`） |
| `pnpm run test:coverage` | 单元 + 集成覆盖率合并 |
| `pnpm run check:standards` | 规范门禁，失败非零退出 |
| `pnpm run verify:bundle` | 产物结构、依赖与可加载性自检 |
| `pnpm audit` | 依赖安全审计 |

---

## 六、文档索引

| 文档 | 内容 |
|---|---|
| [`docs/getting-started.md`](docs/getting-started.md) | 入门指南 |
| [`docs/architecture.md`](docs/architecture.md) | 分层边界、命名、契约、日志 |
| [`docs/deployment.md`](docs/deployment.md) | 部署流程、环境变量、运行形态 |
| [`docs/operations.md`](docs/operations.md) | 运维说明 |
| [`docs/middleware-security.md`](docs/middleware-security.md) | 安全设计与自检项 |
| [`docs/database.md`](docs/database.md) | 数据库使用 |
| [`docs/PostgreSQL.md`](docs/PostgreSQL.md) | PostgreSQL 入口 |
| [`docs/adr-001-sdk-positioning.md`](docs/adr-001-sdk-positioning.md) | SDK 定位决策 |
| [`docs/adr-002-sdk-thin-wrapper.md`](docs/adr-002-sdk-thin-wrapper.md) | SDK 薄封装决策 |
