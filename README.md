# CloudBaseONE

腾讯云开发云函数框架：把「中间件接线、事件形状适配、响应包络、错误归一、打包、产物自检、部署」收敛为一条命令链，
开发者只需要维护 `cloudfunctions/` 下的函数目录。

## 目录

```
├── packages/
│   ├── runtime/src/          # 编排层（core）+ 中间件 + 契约（构建时内联进各函数）
│   ├── wechat-auth/src/      # 微信公众号业务共享包（设备鉴权域 + 动作快照）
│   └── cli/                  # cbf 命令行
├── cloudfunctions/           # 云函数（health 必选，cloudbase / wechat 可选）
├── scripts/                  # 构建、部署、门禁、模板脚本
├── skills/                   # 模板注册表与脚手架
├── types/                    # 端点契约（由 cbf types 生成）
├── docs/                     # 架构、部署、安全与重构方案
└── __tests__/                # 单元 / 集成测试、SDK 桩与测试向量
    ├── unit/
    ├── integration/
    ├── stubs/
    └── vectors/
```

## 快速开始

```bash
pnpm install
cp .env.example .env              # 填写 CLOUDBASE_ENV_ID 等必填项
pnpm run typecheck
pnpm run test                     # 单元测试
pnpm run check:standards          # 规范门禁
pnpm run build                    # 构建全部函数产物
```

> pnpm 12 首次安装可能提示 `ERR_PNPM_IGNORED_BUILDS`（esbuild 的 postinstall 默认被拦）。
> `pnpm-workspace.yaml` 已同时声明 `allowBuilds`（pnpm 11）与 `onlyBuiltDependencies`（pnpm 12）；
> 若仍报错，执行一次 `pnpm approve-builds` 选择 esbuild 即可。该提示不影响依赖可用性——
> `build` / `test` / `check` / `verify` 已在本仓库实测通过。

## 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm run build` | 构建全部函数产物 |
| `pnpm run verify:bundle` | 产物自检（结构、依赖、可加载性） |
| `pnpm run check:standards` | 规范门禁 |
| `pnpm run test` | 单元测试 |
| `pnpm run test:integration` | 集成测试（需 `CLOUDBASE_TEST_ENV_ID`） |
| `pnpm run deploy` | 逐函数部署（需 `tcb login`） |
| `pnpm run cbf dev` | 本地多函数网关（`-w` 热重载） |
| `pnpm run cbf smoke` | 本地冒烟（无需部署） |
| `pnpm run cbf types` | 生成端点契约 |
| `pnpm run cbf sync --list` | 列出框架自带函数（随包分发，无需复制到消费端） |

完整命令与约定见 [`packages/cli/README.md`](packages/cli/README.md)。

## 消费端命令

消费端通过 pnpm workspace 以 `workspace:*` 引用框架包，云函数源码不复制到消费端。在消费端根 `package.json` 中转发以下脚本：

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
| `pnpm run cloudbase:sync` | 调用 `cbf sync --list`，只读列出框架包内自带函数及策略（`health` 必选，`cloudbase` / `wechat` 可选），不复制任何文件；用于确定 `CLOUDBASE_FUNCTIONS` 白名单取值 |
| `pnpm run cloudbase:build` | 调用 `cbf build`：读取 `cloudbase/.env` 的 `CLOUDBASE_FUNCTIONS`，`health` 始终构建，optional 函数仅当列入白名单才构建；再合并消费端 `cloudfunctions/` 自建函数（目录为空则忽略，与包内同名则中止报错）。产物写入 `cloudbase/.cloudbase/<函数名>/`，并生成 `cloudbase/.cloudbase/cloudbaserc.json`，env 值在构建期注入产物 |
| `pnpm run cloudbase:check` | 调用 `cbf check`：执行 13 项规范门禁（目录结构、配置收口、包络构造、共享层边界、运行时纯净、契约一致、模板规范、函数间隔离、CLI 边界等），不写产物，失败即非零退出，适合提交前或 CI 自检 |
| `pnpm run cloudbase:deploy` | 调用 `cbf deploy`：先执行 `build`，再逐个进入 `cloudbase/.cloudbase/<函数名>/` 调用 `tcb fn deploy --force` 上传到开发环境（需先 `tcb login`）；部署后校验 Web 函数路由形态与版本并补全缺失路由 |

典型顺序：`sync`（查可用函数）→ 在 `.env` 配置 `CLOUDBASE_FUNCTIONS` → `build`（本地构建）→ `check`（门禁）→ `deploy`（上传）。

消费端目录约定：

```
consuming-app/
├── .env                       # 配置 + CLOUDBASE_FUNCTIONS 白名单
├── cloudfunctions/            # 消费端自建函数，为空则忽略
└── .cloudbase/                # 构建产物（不入库）
    ├── cloudbaserc.json
    └── <函数名>/
```

## 配置即代码

每个函数目录是五件套，部署参数与环境变量声明都在 `function.config.ts`：

```ts
export default defineFunctionConfig({
    name: 'health',
    timeout: 60,
    memorySize: 1024,
    runtime: 'Nodejs24.11',
    triggers: [{ type: 'http', path: '/health' }],
    envKeys: ['CLOUDBASE_MASTER_KEY', 'CLOUDBASE_MASTER_KEY_NEXT'],
    sync: 'required',
})
```

声明 http 触发即成为 Web 函数，构建期自动生成 `server.js` 与 `scf_bootstrap`，无需手写入口文件。

## 默认云函数与选择策略

`cloudfunctions/` 是框架自带函数，随包分发，消费端不再复制：

| 函数 | 策略 | 说明 |
|---|---|---|
| `health` | **required** | 健康检查，始终构建 |
| `cloudbase` | optional | 设备鉴权 + 配对码 + 云开发信息，需列入 `CLOUDBASE_FUNCTIONS` |
| `wechat` | optional | 微信公众号 API 中转，需列入 `CLOUDBASE_FUNCTIONS` |

```bash
pnpm run cbf sync --list   # 查看框架自带函数及策略
```

消费端在 `.env` 中选择可选函数，留空时只构建 `health`（不会隐式全选）：

```env
CLOUDBASE_FUNCTIONS=wechat,cloudbase
```

## 配置与密钥

- 唯一配置来源：`.env`（不入库），键清单见 `.env.example`
- 构建期把 `.env` 展开后注入产物 banner，根 `cloudbaserc.json` 生成在消费端 `.cloudbase/` 下、不入库
- 不提供任何 `--token` / `--apikey` 命令行参数，凭据只从环境变量读取

## 文档

| 文档 | 内容 |
|---|---|
| [`README.md`](README.md)（本文） | 结构、命令、消费端接入、函数选择策略 |
| `docs/architecture.md` | 分层边界、命名、契约、日志 |
| `docs/deployment.md` | 部署流程、环境变量、运行形态 |
| `docs/middleware-security.md` | 安全设计、自检项与待验证事项 |
| `docs/framework-refactor-plan.md` | 框架化重构方案与逐批执行记录 |
