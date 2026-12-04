# `@cbf/cli` — 云函数开发命令行

单一入口 `cbf`，把构建、自检、门禁、部署、本地调试与资源管理收敛为一套命令。
`build` / `verify` / `check` 已**内联**（直接调用脚本导出的函数，少一层进程；`--json` 下明细进入 `data`）；
`deploy` 仍**转发**既有脚本（行为零差异，需 `tcb` 登录态）；
`dev` / `invoke` / `types` 为自研实现，其中 `dev` 复用 runtime 的 event 归一，保证本地与云端同源。
后续阶段补 `init` / `route`。

## 命令

| 命令 | 作用 |
|---|---|
| `cbf dev [--only <fn>] [--port <n>] [-w]` | 本地多函数网关：按 `function.config.ts` 的 http 触发转发；端口占用自动顺延；`-w` 监听变更并热重载；每次请求打印一行 `方法 路径 → 函数 状态码（耗时）` |
| `cbf invoke <fn> --event <json\|@文件>` | 本地单次调用（Event 形态调试）；响应状态码 ≥400 时退出码为 1 |
| `cbf smoke [--only <fn>]` | 本地冒烟：进程内调用每个函数，校验状态码未 5xx、五项安全响应头与六字段包络；4xx 视为通过 |
| `cbf smoke --device --base <url> [--group <name>]` | 线上设备链路冒烟：签发→配对→会话→列表→续期→宽限重试→吊销→失效校验；`--base` 也可由 `.env` 的 `CLOUDBASE_GATEWAY_BASE` 提供 |
| `cbf sync [--list] [--from <dir>]` | 列出框架自带云函数及其同步策略；`--to` / `--functions` / `--force` 已停用并显式拒绝（源码随包分发，不再复制到消费端） |
| `cbf types` | 生成端点契约 `types/endpoints.json` 与 `types/endpoints.d.ts`（幂等，可入 CI 比对） |
| `cbf build [--report] [--update-baseline] [--fail-on-budget]` | 准备 `.env` 并构建；`--report` 与 `baseline.json` 对比（告警 >110%、超预算 >130%），`--fail-on-budget` 必须与 `--report` 同用，`--update-baseline` 重建基线 |
| `cbf verify [--allow-empty-env-id]` | 产物结构、依赖与可加载性自检 |
| `cbf check` | 规范门禁（目录 / 配置收口 / 包络 / 边界 / 运行时纯净 / 模板） |
| `cbf deploy [--only <fn>] [--dry-run]` | 构建后逐函数部署（需先 `tcb login`）；`--only health` 只部署指定函数（逗号分隔可多个），用于分批上线；`--dry-run` 只打印命令清单，不做云端查询与上传 |
| `cbf env list` | 环境变量清单（只显示是否填写） |
| `cbf function list` | 函数清单与结构性标记（`add` / `remove` 已停用：源码由框架仓库维护，请在仓库端用 `cbf template scaffold`） |
| `cbf template <子命令>` | 转发模板注册表 |
| `cbf cleanup functions [--yes]` | 一次性删除云端全部云函数及其关联网关路由；不带 `--yes` 只列出将删除的函数与路由 |
| `cbf cleanup collections [--yes]` | 一次性删除云端全部 NoSQL 集合；不带 `--yes` 只列出将删除的集合 |

> `cleanup` 为不可逆的破坏性命令，必须显式传 `--yes` 才会执行；`--dry-run` 永远只预览。
> 环境 ID 取 `CLOUDBASE_ENV_ID` 或 `--env-id`，不自动读取 `.env`。
> 集合清理需登录账号具备 `RunCommands` 权限，否则命令会以 `E_CLOUD` 明确报错。

## 全局选项

| 选项 | 说明 |
|---|---|
| `--json` | stdout 只输出一个结果对象 `{ command, ok, exitCode, data?, error? }` |
| `--dry-run` | 只打印将要执行的动作（当前仅 `deploy` 支持：构建后打印部署命令清单，不上传） |
| `--verbose` | 输出更详细日志 |
| `-h, --help` | 全局帮助；`cbf <命令> --help` 只打印该命令的用法，不执行命令 |
| `-v, --version` | 版本 |

## 退出码

| 码 | 含义 |
|---|---|
| 0 | 成功 |
| 1 | 未分类失败 |
| 2 | `E_USAGE` 用法错误 |
| 3 | `E_CONFIG` 配置缺失或非法 |
| 4 | `E_CHECK` 门禁失败 |
| 5 | `E_BUILD` 构建 / 产物自检失败 |
| 6 | `E_AUTH` 认证或权限失败 |
| 7 | `E_NETWORK` 网络或超时 |

## 约定

- **不接收凭据参数**：envId、API Key、主密钥只从 `.env` 或进程环境读取，禁止 `--token` 类参数。
- **不打印取值**：`env list` 只输出键名与是否填写。
- **失败也只输出一个对象**：`--json` 下成功与失败都只有一个结果对象；失败时逐条明细由 `data` 携带，错误由 `error` 携带，不重复写 stdout。
- **未实现的能力显式拒绝**：命令未支持的能力一律返回 `E_USAGE` 并说明原因，不静默降级。
- **与 `pnpm run` 并存**：`cloudbase/package.json` 的 `build` / `verify:bundle` / `check:standards` /
  `deploy` 已指向 CLI，命令与脚本两套入口行为一致。

## 目录

```
packages/cli/
├── package.json          # bin: cbf
└── src/
    ├── index.mjs         # 命令表、帮助、版本、统一退出码
    ├── config.ts         # function.config.ts 的类型与 defineFunctionConfig（仅类型 + 恒等函数）
    ├── lib/              # args / context / errors / exec / bundle / env-inject
    └── commands/         # dev（dev/invoke）、types、pipeline（build/verify/check/deploy）、resources（env/function/template）
```
