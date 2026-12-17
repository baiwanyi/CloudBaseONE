# CloudBaseone CLI

云函数开发命令行，单一入口 `cbf`（`bin` 指向 `src/index.mjs`，Node ≥ 20）。
把构建、自检、门禁、部署、本地调试、冒烟、契约生成与云端清理收敛到一套命令。

## 实现方式

| 类型 | 命令 | 实现方式 |
|---|---|---|
| 内联 | `build` / `verify` / `check` | 直接调用 `scripts/` 导出的函数，少一层进程；`--json` 下进度转 stderr、明细进 `data` |
| 转发 | `deploy` | 调用 `scripts/deploy/deploy-functions.mjs`，需 tcb 登录态 |
| 自研 | `dev` / `invoke` / `smoke` / `sync` / `types` / `env` / `function` / `template` | 位于 `src/commands/` |

## 命令

命令按用途分为六组，与 `src/index.mjs` 的 `COMMANDS` 一一对应。分组只是文档组织方式，
不改变命令注册与全局帮助顺序。`cbf <命令> --help` 打印该命令的 `summary`（来自命令文件）
与 `usage`（来自 `src/index.mjs` 的 `COMMANDS`），不读取本表。

### 本地开发

| 命令 | 参数 | 说明 |
|---|---|---|
| `dev` | `[--only <fn>] [--port <n>] [-w]` | 本地多函数网关：按 `function.config.ts` 的 http 触发转发；端口占用自动顺延（最多 20 次）；`-w` 递归监听源码并热重载（Linux 下 `fs.watch recursive` 受限） |
| `invoke` | `<fn> --event <json\|@文件>` | 本地单次调用 Event 形态函数；函数名必须在 `cloudfunctions/` 目录枚举内；`@文件` 必须位于项目根内；状态码 ≥ 400 时退出码 1 |

### 冒烟验证

| 命令 | 参数 | 说明 |
|---|---|---|
| `smoke` | `[--only <fn>]` | 本地冒烟：进程内加载并调用探针事件，校验无 5xx、五项安全响应头与六字段包络；4xx 视为通过 |
| `smoke --device` | `[--base <url>] [--group <g>]` | 线上设备链路：签发→配对→会话→列表→续期→宽限重试→轮换后会话→吊销→失效校验（9 步）。`--base` 可由 `.env` 的 `CLOUDBASE_GATEWAY_BASE` 提供；需 `CLOUDBASE_APIKEY`；自动吊销临时设备，不打印令牌明文 |

### 契约与同步

| 命令 | 参数 | 说明 |
|---|---|---|
| `sync` | `[--from <dir>] [--list]` | 列出框架自带函数及其 `sync` 策略；裸调用与 `--list` 等价；`--to` / `--functions` / `--force` 显式拒绝（`E_USAGE`） |
| `types` | — | 生成 `types/endpoints.json` 与 `types/endpoints.d.ts`；包络类型 re-export runtime 定义，输出幂等可入 CI |

### 构建与交付

| 命令 | 参数 | 说明 |
|---|---|---|
| `build` | `[--report] [--update-baseline] [--fail-on-budget]` | 先跑 `prepare-env.mjs` 再打包；`--report` 与 `baseline.json` 对比（>110% 告警、>130% 超预算）；`--fail-on-budget` 必须与 `--report` 同用，超预算以 `E_BUILD` 失败并附逐条明细 |
| `verify` | `[--allow-empty-env-id]` | 产物结构、依赖声明与可加载性自检；明细随 `--json` 进入 `data` |
| `check` | — | 规范门禁：目录 / 配置收口 / 包络 / 共享层边界 / 运行时纯净 / 模板 |
| `deploy` | `[--only <fn>] [--dry-run]` | 先构建再逐函数上传；Event 函数部署后同步定时触发器（查询现状、删除多余或 cron 变更项、创建缺失项；仅云函数 V1/SCF 后端可用，云函数 V2/cbf 后端不支持定时触发器，替代方案见 `docs/deployment.md`）；`--only` 逗号分隔支持分批；`--dry-run` 跳过构建、只预演部署命令与触发器计划，不查询云端、不上传 |

### 资源管理

| 命令 | 参数 | 说明 |
|---|---|---|
| `env` | `list` | 环境变量清单，只显示键名与是否填写，绝不回显取值；与构建期共用 `loadEnvFile` 解析规则 |
| `ai` | `check [--provider <name>] [--model <id>]` | AI 模型可用性预检（`DescribeAIModels` / `DescribeManagedAIModelList`）；需 `.env` 的 `CLOUDBASE_ENV_ID` / `CLOUDBASE_SECRET_ID` / `CLOUDBASE_SECRET_KEY`（可选 `CLOUDBASE_SECRET_TOKEN`）；模型不可用退出码 4 |
| `pg` | `list \| check [--dir <path>]` | PostgreSQL 迁移目录校验（默认 `cloudbase/migrations`，与官方 `tcb db pg migration` / MCP 写入路径一致；`--dir` 必须在项目根内）；校验 `<14位UTC时间戳>_<小写字母下划线名称>.sql` 命名、UTC 时间戳合法性、版本唯一与 SQL 非空；`check` 有问题退出码 4；远端执行仍用官方 `tcb db pg migration up / fetch` 或 MCP `managePgDatabase` |
| `function` | `list` | 列出包内函数与结构性标记。`add` / `remove` 已停用并返回 `E_USAGE`：源码由框架仓库维护，新增请在仓库端用 `cbf template scaffold` |
| `template` | `list \| show \| scaffold \| validate` | 转发 `scripts/template/template.mjs` |

## 全局选项

| 选项 | 说明 |
|---|---|
| `--json` | stdout 只输出一个结果对象 `{ command, ok, exitCode, data?, error? }`；诊断走 stderr |
| `--dry-run` | 只预演不执行；`deploy` 跳过构建与上传 |
| `--verbose` | 输出更详细日志 |
| `-h, --help` | 无命令时打印全局帮助；跟在命令后只打印该命令用法，不执行 |
| `-v, --version` | 打印包版本号（读取 `packages/cli/package.json`） |

布尔选项（含 `--device`、`--watch`、`--report` 等）不消耗下一个 token，
因此 `cbf --json function list` 这类全局选项前置写法与 `cbf function list --json` 等价。

## 退出码

`EXIT` 定义于 `src/lib/errors.mjs`，数值是对外契约：

| 码 | 常量 | 含义 |
|---|---|---|
| 0 | `OK` | 成功 |
| 1 | `FAILURE` | 未分类失败（含 `E_INTERNAL`、`E_DEPLOY`、`E_CLOUD`、`E_SMOKE`） |
| 2 | `USAGE` | 用法错误、不支持的参数、未知命令 |
| 3 | `CONFIG` | 配置缺失或非法（缺 `.env` 必填项、缺环境 ID、缺网关基址） |
| 4 | `CHECK` | `check` 规范门禁失败 |
| 5 | `BUILD` | `build` / `verify` 失败或产物体积超预算 |
| 6 | `AUTH` | 认证失败（常量已定义，当前命令未使用） |
| 7 | `NETWORK` | 网络或超时（常量已定义，当前命令未使用） |

任何失败都只抛 `CliError`，由入口统一转成 stderr 提示与退出码；命令内部不调用 `process.exit`。
`--json` 下失败也只输出一个结果对象，`data` 携带逐条明细，`error` 携带 `{ code, message }`。

## 约定

- **环境配置**：`build` / `dev` / `invoke` / `smoke` / `env` 从 `.env` 或进程环境读取配置。
- **不接收令牌类参数**：无 `--token` / `--secret` / `--apikey` 等凭据参数；API Key 只从环境读取。
- **不打印取值**：`env list` 只输出键名与是否填写；`smoke --device` 只输出状态码与错误码。
- **未实现的能力显式拒绝**：不支持的参数返回 `E_USAGE` 并说明原因，不静默忽略。
- **进程调用不用 shell**：`spawnSync` 一律数组传参，`--command` 的 JSON 不经过 shell 转义。
- **与 `pnpm run` 并存**：根 `package.json` 的 `build` / `verify:bundle` / `check:standards` /
  `deploy` / `test` 指向 CLI 或其内联脚本，命令与脚本两套入口行为一致。

## 目录

```
packages/cli/
├── package.json                        # bin: cbf；type: module；engines.node >= 20
└── src/
    ├── index.mjs                       # 命令表、帮助、版本、参数解析、统一错误与退出码
    ├── config.ts                       # function.config.ts 的类型与 defineFunctionConfig（仅类型 + 恒等函数）
    ├── lib/
    │   ├── args.mjs                    # parseArgs / readFlag / readValue，布尔标志白名单
    │   ├── bundle.mjs                  # esbuild 打包并加载 TS 入口，产物路径约束在项目根内
    │   ├── context.mjs                 # 项目根、全局开关、log / logError / emit
    │   ├── device-flow.mjs             # 线上设备链路 9 步探测（只依赖 node:crypto 与 fetch）
    │   ├── env-inject.mjs              # .env 注入进程环境
    │   ├── errors.mjs                  # EXIT 表与 CliError
    │   ├── exec.mjs                    # spawnSync 封装，JSON 模式捕获 stdout/stderr
    │   ├── functions.mjs               # cloudfunctions/ 目录与函数名枚举（白名单来源）
    │   └── size-report.mjs             # 体积基线读写与对比报告
    └── commands/
        ├── ai.mjs                      # ai check：AI 模型可用性预检
        ├── dev.mjs                     # dev / invoke 的参数校验、启动与命令分派
        ├── dev-handlers.mjs            # 路由加载、请求处理与热重载装配（依赖注入）
        ├── pg.mjs                      # pg list / check：PostgreSQL 迁移目录校验
        ├── pipeline.mjs                # build / verify / check / deploy
        ├── resources.mjs               # env / function / template
        ├── smoke.mjs                   # 本地冒烟 / smoke --device
        ├── sync.mjs                    # 框架自带函数清单
        └── types.mjs                   # 端点契约生成
```
