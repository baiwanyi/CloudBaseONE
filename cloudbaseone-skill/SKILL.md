---
name: cloudbaseone-skill
description: CloudBaseONE 仓库的云函数模板管理技能，覆盖模板注册表维护、脚手架生成、注册表一致性校验与新增云函数的标准流程。当需要新增云函数、新增或修改模板、登记模板元数据、排查 `cbf template validate` 报错、确认模板触发方式与结构约定，或询问「云函数怎么建」「模板在哪」「scaffold 怎么用」时使用。不适用于只修改已有函数业务逻辑的场景。
---

# CloudBaseONE 云函数模板技能

把「新增一个云函数」固化为注册表驱动的生成流程：模板本体在磁盘、元数据在 `cloudbaseone-skill/templates/registry.json`、生成与校验共用 `scripts/template/template.mjs`。注册表与磁盘必须保持一致，`check:standards` 的「模板注册表」与「模板规范」两项负责守门。

## 何时使用

- 新增云函数（事件型或 HTTP 型）
- 新增、修改或删除模板变体
- 确认模板的触发方式、入参、返回值、依赖、错误处理与日志约定
- 排查 `cbf template validate` 或「模板注册表」门禁报错

不适用场景：只改已有函数 `cloudfunctions/<函数名>/` 的业务逻辑，不涉及模板。

## 目录与路径

本仓库是单包根工程，根即项目根；不存在 `cloudbase/` 子目录，也不要使用 `pnpm --dir cloudbase`。

```
cloudbaseone/
├── cloudbaseone-skill/
│   ├── SKILL.md                   # 本文件：模板规范与操作方式
│   └── templates/
│       ├── registry.json          # 唯一注册表：模板元数据 + 磁盘位置
│       └── event-function/        # 模板本体，目录名 = 模板 id
│           ├── index.ts           # 入口（固定名，导出 main）
│           ├── function.config.ts # 部署配置
│           ├── package.json       # name 随生成改写，main 固定 index.ts
│           ├── tsconfig.json      # 与其它函数同口径，勿单独改
│           └── README.md          # 模板用法（生成后改写为具体函数说明）
├── cloudfunctions/                # 只放真实可部署函数，不放模板
└── scripts/template/template.mjs  # 模板脚本：注册表读写、校验、生成
```

命名规则（由 `validate` 强制）：

| 对象 | 规则 | 示例 |
|---|---|---|
| 模板目录 | kebab-case，与 `registry.json` 的 `id` 完全一致 | `event-function` |
| 模板 id | 同上，且全局唯一 | `event-function` |
| 生成后的函数名 | 小写字母开头，仅字母数字与连字符 | `health`、`image-proxy` |

模板不放在 `cloudfunctions/`：该目录每个子目录都会被构建与部署，模板混入会被误发布。不参与构建的目录须以 `_` 或 `.` 开头。

## 命令入口

CLI 转发入口 `cbf template` 只登记四个子命令，其余参数透传给脚本：

| 子命令 | 用法 | 说明 |
|---|---|---|
| `list` | `cbf template list [--json]` | 列出 id / 触发方式 / 来源目录 |
| `show` | `cbf template show <id>` | 输出模板完整元数据（JSON） |
| `scaffold` | `cbf template scaffold <函数名> [--template <id>]` | 在 `cloudfunctions/` 下生成并改名，拒绝覆盖已存在目录；默认模板 `event-function` |
| `validate` | `cbf template validate` | 校验注册表与磁盘一致性，失败非零退出 |

脚本层另支持 `add <id> [--from <目录>]` 与 `remove <id> [--delete-files]`，但 `cbf template` 的文档面未登记这两个子命令。需要注册新模板时直接编辑 `cloudbaseone-skill/templates/registry.json`，或显式调用脚本：

```bash
pnpm run template add <id> [--from <目录>]
pnpm run template remove <id> [--delete-files]
```

`pnpm run template` 映射到 `node scripts/template/template.mjs`；`pnpm run cbf template` 走 CLI 转发。二者都可用，优先用 `cbf template` 的四个已登记子命令。

## 生成新云函数

```bash
pnpm run cbf template scaffold image-proxy --template event-function
```

`scaffold` 只新建目录，不覆盖已存在函数。它自动改写：

1. `package.json` 的 `name`（设为函数名）与 `main`（固定 `index.ts`）
2. `function.config.ts` 的 `name` 与 http 触发 `path`
3. `index.ts` 的 `PATH_PREFIX`、`createConsoleRequestLogger('<scope>')` 的作用域
4. 相对导入前缀与 `tsconfig.json` 的 `extends` / `rootDir`，按模板目录与生成目录的实际层级差重写

生成后按以下顺序收尾：

1. 在 `function.config.ts` 的 `envKeys` 显式声明必填环境变量（不需要时写 `[]`）；可缺省变量放 `optionalEnvKeys`
2. 改 `index.ts` 的路由、数据形状与业务分发；业务逻辑放 `lib/`
3. 需要读配置时新建 `lib/config.ts` 作为唯一收口点，入口与业务模块不得直接读 `process.env`
4. 改写生成目录的 `README.md`，写清接口、配置项与限制
5. 不修改根 `tsconfig.json`：`include` 已覆盖 `cloudfunctions/**/*.ts`
6. 执行 `pnpm run cbf check && pnpm run typecheck && pnpm run build && pnpm run verify:bundle`

需要 HTTP 直连时，在 `function.config.ts` 声明 `{ type: 'http', path: '/<函数名>' }`，构建期自动生成 `server.js` 与 `scf_bootstrap`，无需手写入口。

## 模板元数据

每个模板在 `registry.json` 必须完整声明下列 13 个字段，缺一即 `validate` 失败：

| 字段 | 含义与要求 |
|---|---|
| `id` | kebab-case，与目录名一致且全局唯一 |
| `title` / `description` | 展示名与适用场景，禁止留「待补充」 |
| `source` | 模板目录相对路径，如 `cloudbaseone-skill/templates/event-function` |
| `entry` | 入口文件名，通常 `index.ts` |
| `files` | 模板文件清单，必须与磁盘实际文件一致 |
| `trigger` | 触发方式，含 `type`（`event` / `http`）、`invoke` 示例、`detect` 判定口径 |
| `params` | 入参数组，每项含 `name` 与 `description` |
| `returns` | 返回值，含 `fields`（六字段包络）、`statusCodes` |
| `dependencies` | 依赖，含 `runtime`、`sourceModules`、`envVariables` |
| `errorHandling` | 归一器、未知异常映射、路由失败码、禁止回显项 |
| `logging` | 实现方式、固定字段、升级路径 |
| `example` | 调用与响应示例 |

`add` 只写入骨架字段，必须补齐 `title` / `description` / `trigger` / `params` / `returns` / `example` 后才算完成。更新模板时同步编辑模板目录与 `registry.json`，结构与文件必须一致。

已注册模板：`event-function` —— 事件型最小入口，用 `createHttpFunction` + 404/405 分支 + 六字段包络 + `createConsoleRequestLogger`，无运行时依赖、无环境变量；适合定时任务、SDK `callFunction` 调用，或暂不需要 URL 直连的函数。

## 校验机制

`check:standards` 共 13 项规则，其中与模板直接相关的两项：

1. **模板规范**（`checkTemplateUsage`）：每个 `cloudbaseone-skill/templates/<id>/index.ts` 必须同时包含 `shared/envelope`、`shared/error-normalizer`、`shared/request-log` 与 `createHttpFunction`，防止模板把旧写法复制给新函数。
2. **模板注册表**（`validateTemplates`）：注册表可解析、`templates` 数组存在、13 个必填字段齐、id 规范且唯一、`source` 目录存在、`files` 声明齐全、`entry` 存在、`trigger.type` 存在、`params` 为数组且每项含 `name`/`description`、`returns.fields` 为数组、`dependencies` / `errorHandling` / `logging` / `example` 为对象；磁盘有模板目录但未登记也会报错。

单跑校验：`pnpm run cbf template validate` 或 `pnpm run template validate`。

常见报错与处置：

| 报错 | 原因 | 处置 |
|---|---|---|
| `模板注册表不是合法 JSON` | 手工编辑引入注释或尾逗号 | 使用严格 JSON，去掉注释 |
| `模板注册表缺少 templates 数组` | 顶层结构被破坏 | 恢复 `templates` 数组 |
| `source 目录不存在` | 模板目录移动/删除但注册表未改 | 改 `registry.json` 或恢复目录 |
| `source 缺少声明文件 x` | `files` 与磁盘不一致 | 补齐文件或修正 `files` |
| `id 须为 kebab-case` / `id 重复` | id 命名不合规或重复 | 改为小写字母开头的连字符格式且唯一 |
| `模板目录未在 registry.json 登记` | 新建目录忘了登记 | 编辑 `registry.json` 或 `pnpm run template add <id>` |
| `目标目录已存在，拒绝覆盖` | 函数名冲突 | 换名，或先删除旧目录 |

## 入口硬约束

1. 入口只保留「作用域 + 守卫 + 分发 + 错误映射 + 日志」，业务逻辑进 `lib/`。
2. 所有 `process.env` 读取收敛到 `lib/config.ts`，入口与业务模块不得直接读取。
3. 响应一律经 `okEnvelope` / `failEnvelope` / `internalEnvelope` 构造，禁止手写六字段对象。
4. `normalizeError` 必须用 `createEnvelopeNormalizer` 包装，`mapError` 内不得做 I/O，任何异常都要落到包络。
5. 模板必须能通过根 `tsconfig.json` 的 typecheck（`include` 已含 `cloudbaseone-skill/templates/**/*.ts`）。
6. 平台不向函数注入临时凭据；访问数据库须显式提供身份（如服务端 `CLOUDBASE_APIKEY` 经 `accessKey` 传入 `cloudbase.init`）。形态选择只看是否需要 URL 访问，不看是否依赖数据库。

## 参考

- 模板本体说明：[`cloudbaseone-skill/templates/event-function/README.md`](templates/event-function/README.md)
- 注册表：[`cloudbaseone-skill/templates/registry.json`](templates/registry.json)
- 模板脚本：[`scripts/template/template.mjs`](../scripts/template/template.mjs)
- 架构与云函数规范：[`docs/architecture.md`](../docs/architecture.md)
- 运行时 API：[`packages/runtime/README.md`](../packages/runtime/README.md)
