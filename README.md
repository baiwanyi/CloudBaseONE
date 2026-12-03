# CloudBaseONE

腾讯云开发云函数框架：把「中间件接线、事件形状适配、响应包络、错误归一、打包、产物自检、部署」收敛为一条命令链，
开发者只需要维护 `cloudbase/cloudfunctions/` 下的函数目录。

- 框架层：`cloudbase/packages/{runtime,wechat-auth,cli}`
- 默认云函数：`cloudbase/cloudfunctions/{health,cloudbase,wechat}`
- 测试：`__tests__/cloudbase/{unit,integration,stubs}`、`__tests__/vectors`

## 目录

```
├── cloudbase/                    # 框架与默认云函数
│   ├── packages/
│   │   ├── runtime/src/          # 编排层（core）+ 中间件 + 契约（构建时内联进各函数）
│   │   ├── wechat-auth/src/      # 微信公众号业务共享包（设备鉴权域 + 动作快照）
│   │   └── cli/                  # cbf 命令行
│   ├── cloudfunctions/           # 默认云函数（health 必选，cloudbase / wechat 可选）
│   ├── scripts/                  # 构建、部署、门禁、模板脚本
│   ├── skills/                   # 模板注册表与脚手架
│   ├── types/                    # 端点契约（由 cbf types 生成）
│   └── docs/                     # 架构、部署、安全与重构方案
├── __tests__/cloudbase/          # 单元 / 集成测试与 SDK 桩
└── __tests__/vectors/            # 测试向量
```

`package.json` 与 `pnpm-workspace.yaml` 只提供根级脚本与 `vitest`（供 `__tests__` 解析），
实际构建与运行都在 `cloudbase/` 内完成。

## 快速开始

```bash
pnpm install
pnpm run typecheck          # 等价于 pnpm --dir cloudbase run typecheck
pnpm run test               # 单元测试
pnpm run check              # 规范门禁
cd cloudbase && cp .env.example .env    # 填写 CLOUDBASE_ENV_ID 等必填项
pnpm run build
```

> pnpm 12 首次安装可能提示 `ERR_PNPM_IGNORED_BUILDS`（esbuild 的 postinstall 默认被拦）。
> `pnpm-workspace.yaml` 已声明 `onlyBuiltDependencies`；若仍报错，执行一次 `pnpm approve-builds` 选择 esbuild。
> 该提示不影响依赖可用性——`build` / `test` / `check` / `verify` 已在本仓库实测通过。

常用命令（`cloudbase/` 下）：

| 命令 | 作用 |
|---|---|
| `pnpm run build` | 构建全部函数产物 |
| `pnpm run test` | 单元测试 |
| `pnpm run check:standards` | 规范门禁 |
| `pnpm run deploy` | 逐函数部署（需 `tcb login`） |
| `pnpm run cbf dev` | 本地多函数网关 |
| `pnpm run cbf smoke` | 本地冒烟（无需部署） |
| `pnpm run cbf sync --list` | 查看默认函数的同步策略 |

完整命令与约定见 [`cloudbase/packages/cli/README.md`](cloudbase/packages/cli/README.md)。

## 默认云函数的同步策略

`cloudbase/cloudfunctions/` 是框架自带函数，消费方按需同步：

| 函数 | 策略 | 说明 |
|---|---|---|
| `health` | **required** | 健康检查，必选 |
| `cloudbase` | optional | 设备鉴权 + 配对码 + 云开发信息 |
| `wechat` | optional | 微信公众号 API 中转 |

```bash
cd cloudbase
pnpm run cbf sync --list                                  # 查看策略
pnpm run cbf sync --to ../my-app --functions wechat       # 同步 health + wechat
```

## 配置与密钥

- 唯一配置来源：`cloudbase/.env`（不入库），键清单见 `cloudbase/.env.example`
- 构建期把 `.env` 展开后注入产物 banner，`cloudbaserc.json` 由构建生成、不入库
- 不提供任何 `--token` / `--apikey` 命令行参数，凭据只从环境变量读取

## 文档

| 文档 | 内容 |
|---|---|
| [`cloudbase/README.md`](cloudbase/README.md) | 模块结构与关键约束 |
| [`cloudbase/docs/architecture.md`](cloudbase/docs/architecture.md) | 分层边界、命名、契约、日志 |
| [`cloudbase/docs/deployment.md`](cloudbase/docs/deployment.md) | 部署流程、环境变量、运行形态 |
| [`cloudbase/docs/middleware-security.md`](cloudbase/docs/middleware-security.md) | 安全设计、自检项与待验证事项 |
| [`cloudbase/docs/framework-refactor-plan.md`](cloudbase/docs/framework-refactor-plan.md) | 框架化重构方案与逐批执行记录 |
