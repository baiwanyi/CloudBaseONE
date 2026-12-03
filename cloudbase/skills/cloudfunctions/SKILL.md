---
name: cloud-function-template
description: 云函数模板的注册、检索、生成与校验。当需要新增云函数、复制模板、修改模板结构、登记模板元数据、排查模板与注册表不一致，或询问「云函数怎么建」「模板在哪」「scaffold 怎么用」时使用。覆盖触发方式、入参、返回值、依赖、错误处理与日志六类结构定义。
---

# 云函数模板技能

把「新增一个云函数」从手工复制改为**注册表驱动的生成**：模板本体在磁盘、元数据在注册表、
生成与校验走同一个 CLI。三者由 `check:standards` 的「模板注册表」项守门，不一致即 CI 失败。

## 何时使用

- 要新增云函数（事件型或 HTTP 型）
- 要新增/修改/删除一个模板变体
- 要确认某个模板的触发方式、入参、返回值、依赖、错误处理与日志约定
- 模板与 `skills/cloudfunctions/templates/registry.json` 出现不一致（`validate` 报错）

不适用：只改已有函数的业务逻辑（直接改 `cloudfunctions/<函数名>/`，不涉及模板）。

## 存放位置与命名

```
cloudbase/
├── skills/
│   └── cloudfunctions/
│       ├── SKILL.md               # 本文件：模板规范与操作方式
│       └── templates/
│           ├── registry.json      # 唯一注册表：模板元数据 + 磁盘位置
│           └── event-function/    # 模板本体，目录名 = 模板 id
│               ├── index.ts       # 入口（固定名，导出 main）
│               ├── package.json   # name 随生成改写，main 固定 index.ts
│               ├── tsconfig.json  # 与函数同口径，勿单独改
│               └── README.md      # 模板用法（生成后需改写为具体函数说明）
└── cloudfunctions/                # 只放真实可部署函数，不再放模板
```

命名规则（由 `validate` 强制）：

| 对象 | 规则 | 示例 |
|---|---|---|
| 模板目录 | kebab-case，与 `registry.json` 的 `id` 完全一致 | `event-function`、`http-function` |
| 模板 id | 同上，且全局唯一 | `event-function` |
| 生成后的函数名 | 小写字母开头，仅字母数字与连字符 | `wechat`、`image-proxy` |

模板不再放在 `cloudfunctions/` 下：该目录的每个子目录都会被构建与部署，模板混入会被误发布。

## 模板结构定义

每个模板在 `registry.json` 里必须完整声明六类信息（缺一即 `validate` 失败）：

| 字段 | 含义 | 要求 |
|---|---|---|
| `trigger` | 触发方式 | 含 `type`（`event` / `http`）、`invoke` 示例、`detect`（如何判定） |
| `params` | 入参 | 数组，每项含 `name` / `location` / `required` / `description` |
| `returns` | 返回值 | 含 `shape`、`fields`（六字段包络）、`statusCodes` |
| `dependencies` | 依赖 | 含 `runtime`（npm 包）、`sourceModules`（shared/middleware 模块）、`envVariables` |
| `errorHandling` | 错误处理 | 归一器、未知异常映射、路由失败码、禁止回显项 |
| `logging` | 日志 | 实现方式、固定字段、升级路径（审计/落库） |

另需 `id` / `title` / `description` / `source` / `entry` / `files` / `example`。

已注册模板：`event-function` —— 事件型最小入口，`createHttpFunction` + 404/405 + 六字段包络 +
`createConsoleRequestLogger`，无运行时依赖、无环境变量；适合定时任务与 SDK `callFunction` 调用。
需要 HTTP 直连时在 `function.config.ts` 的 `triggers` 中声明 `{ type: 'http', path: '/xxx' }`，
构建期自动生成 `server.js` 与 `scf_bootstrap`，无需手写。

## 操作方式

脚本：`cloudbase/scripts/template/template.mjs`，或 `pnpm --dir cloudbase run template <子命令>`。

| 操作 | 命令 | 说明 |
|---|---|---|
| 检索 | `template list` | 列出 id、触发方式、来源目录 |
| 查看 | `template show <id>` | 输出完整元数据（JSON） |
| 生成 | `template scaffold <函数名> [--template <id>]` | 在 `cloudfunctions/` 下生成并改名，**拒绝覆盖已存在目录** |
| 新增模板 | `template add <id> [--from <目录>]` | 登记到注册表；`--from` 省略时取 `skills/cloudfunctions/templates/<id>` |
| 更新模板 | 直接编辑 `skills/cloudfunctions/templates/<id>/` 与 `skills/cloudfunctions/templates/registry.json` | 结构与文件必须同步改，否则 `validate` 报错 |
| 删除模板 | `template remove <id> [--delete-files]` | 默认只删注册项，加 `--delete-files` 才删目录 |
| 校验 | `template validate` | 注册表与磁盘一致性，失败非零退出 |

`scaffold` 会自动改写四处：`package.json` 的 `name`、`function.config.ts` 的 `name` 与 http 触发 `path`、
`index.ts` 的 `PATH_PREFIX`、日志 scope 的 `createConsoleRequestLogger('<name>')`。生成后只需在
`function.config.ts` 的 `envKeys` 显式声明该函数读取的环境变量（不需要时写 `[]`），
无需修改任何框架脚本或 tsconfig。

## 调用示例

新增一个 `image-proxy` 函数：

```bash
cd cloudbase
pnpm run template scaffold image-proxy --template event-function
# ✔ 已按模板 event-function 生成 cloudfunctions/image-proxy

# 1. 改 function.config.ts 的 envKeys 与 triggers（要 HTTP 直连就声明 http 触发）
# 2. 改 index.ts 的路由与数据形状，业务代码放 lib/
# 3. 改写 cloudfunctions/image-proxy/README.md
# 4. 无需改 tsconfig include 与构建脚本：include 已覆盖 cloudfunctions/**/*.ts
pnpm run check:standards && pnpm run typecheck && pnpm run build
node scripts/build/verify-bundle.mjs --allow-empty-env-id
```

生成后的入口行为（事件调用）：

```bash
tcb fn invoke image-proxy -d '{"httpMethod":"GET","path":"/ping"}'
```

返回六字段包络：

```json
{
    "ok": true,
    "requestId": "…",
    "action": null,
    "data": { "pong": true, "serverTime": 1796053012424 },
    "error": null,
    "meta": { "attempts": 0, "durationMs": 1 }
}
```

异常时同样返回包络（不抛裸异常）：

```json
{
    "ok": false,
    "requestId": "…",
    "action": null,
    "data": null,
    "error": { "code": "INTERNAL_ERROR", "errcode": null, "message": "服务异常", "retryable": false },
    "meta": { "attempts": 0, "durationMs": 1 }
}
```

## 校验机制

三道闸，全部失败即非零退出：

1. `template validate` —— 注册表可解析、id 规范且唯一、必填字段齐、`source` 目录存在、
   `files` 声明齐全、`entry` 存在、`trigger/params/returns` 结构合法、**磁盘有目录但未登记**也会报错。
2. `check:standards` 的「模板注册表」项 —— 直接调用上面的校验，纳入 CI。
3. `check:standards` 的「模板规范」项 —— 每个模板的 `index.ts` 必须引用
   `packages/runtime/src/shared/envelope`、`packages/runtime/src/shared/error-normalizer`、`packages/runtime/src/shared/request-log` 与 `createHttpFunction`，
   防止模板把旧写法复制给新函数。

常见错误信息与处置：

| 报错 | 原因 | 处置 |
|---|---|---|
| `模板注册表不是合法 JSON` | 手工编辑引入了注释或尾逗号 | 严格 JSON，去掉注释 |
| `source 目录不存在` | 模板目录被移动/删除但注册表未改 | 改 `registry.json` 或恢复目录 |
| `source 缺少声明文件 x` | `files` 与磁盘不一致 | 补齐文件或修正 `files` |
| `模板目录未在 registry.json 登记` | 新建了目录忘了登记 | `template add <id>` |
| `目标目录已存在，拒绝覆盖` | 函数名冲突 | 换名，或先删除旧目录 |

## 硬约束（新增模板时必须遵守）

1. 入口只保留「作用域 + 守卫 + 分发 + 错误映射 + 日志」，业务逻辑进 `lib/`。
2. 配置读取收敛到 `lib/config.ts`，入口与业务模块不得直接读 `process.env`（ESLint 会报错）。
3. 响应一律经 `okEnvelope` / `failEnvelope` / `internalEnvelope` 构造，禁止手写六字段。
4. `normalizeError` 必须用 `createEnvelopeNormalizer` 包装，保证任何异常都能落到包络。
5. 模板必须能在 `skills/cloudfunctions/templates/` 下通过 `typecheck`（已纳入 `cloudbase/tsconfig.json` 的 include）。
6. 新增模板后同步 `registry.json`，并为它写清 `trigger` / `params` / `returns` / `dependencies` /
   `errorHandling` / `logging` 六类信息——只登记 id 的模板视为未完成。
