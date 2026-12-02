# 安装与构建

本文说明本地环境要求、常用命令、构建产物形态，以及依赖随包上传的策略。

## 前置条件

- Node.js **24.11**（云函数运行时；本地跑集成测试也需 24.x）
- pnpm 11+

## 安装与构建

```bash
pnpm --dir cloudbase install          # 根目录唯一一次安装，不影响根工程
pnpm --dir cloudbase run prepare:env  # 可选：单独初始化 .env（build / deploy 会自动调用）
pnpm --dir cloudbase run typecheck    # TS7 只检查，不产出
pnpm --dir cloudbase run build        # 遍历所有函数，产出 dist/<函数名>/ 并把生产依赖打进包内
pnpm --dir cloudbase run verify:bundle # 部署包自检：结构、依赖、配置展开与隔离加载探针
pnpm --dir cloudbase run lint
pnpm --dir cloudbase run test         # 单元测试
pnpm --dir cloudbase run test:integration   # 集成测试（需 CLOUDBASE_TEST_ENV_ID）
```

## 构建产物：代码压缩

产物按生产标准压缩：esbuild `minify: true` + `keepNames: true`——后者保留函数与类名，
使云端堆栈与日志仍能定位到具体实现。以下是某次完整构建的实测值，具体体积以构建日志为准：

| 产物 | 压缩前 | 压缩后 | gzip（仅报告） |
|------|--------|--------|------|
| `wechat/index.js` | 384.6 KiB | 308.7 KiB | 78.2 KiB |
| `health/index.js` | 18.0 KiB | 10.7 KiB | 4.0 KiB |
| `health/server.js` | 20.3 KiB | 11.9 KiB | 4.4 KiB |

gzip 数字只在构建日志与包自检里做体积报告，**不生成 `.js.gz` 文件**：云函数入口必须是 `.js`
（Node 直接执行），平台上传自带压缩，额外副本既不会被加载也没有传输收益。

线上排障需要可读堆栈时，可临时把 `build-functions.mjs` 的 `minify` 关掉重新构建部署，
排查完再恢复。

## .env 自动初始化

首次运行 `build` 或 `deploy` 时，`scripts/build/prepare-env.mjs` 会：

1. 若 `.env` 不存在，从 `.env.example` 复制生成
2. `CLOUDBASE_MASTER_KEY` / `CLOUDBASE_MASTER_KEY_NEXT` 为空时，用 `randomBytes(32)` 自动生成
3. `CLOUDBASE_ENV_ID` 为空时，从 VSCode 设置 `zhai.cloudbase.envId` 自动读取（工作区设置优先、用户设置兜底）
4. 旧 `.env` 缺少模板新增的键时自动补齐（用模板默认值）；模板已移除的键只提示、不自动删除
5. `CLOUDBASE_APIKEY` **不会自动生成**：需在控制台创建 `api_key` 类型（`role=service_role`）的服务端
   API Key 后手工填入。它会被注入为函数环境变量，是云函数访问数据库的唯一凭据——平台不向函数
   注入临时密钥，缺这一项时所有查库操作都会报 `MISSING_CREDENTIALS`

**绝不覆盖已有值**：已填写的密钥与环境 ID 保持原样，重建不会换密钥导致历史密文失效。
主密钥只写入被 `.gitignore` 忽略的 `.env`，日志只提示「已生成」不输出取值，请自行备份。

## 依赖承载方式

`@cloudbase/js-sdk` **不能**被 esbuild 内联成单文件。该包在 Node 入口里用
`createRequire(import.meta.url)` 做动态加载，打成 CJS 后 `import.meta.url` 变为 `undefined`，
产物一加载就抛 `ERR_INVALID_ARG_VALUE`（已实测）。

同时 Node 22 及以上运行时**不再支持云端安装依赖**（CLI 3.9 帮助明示 `installDependency` 会被忽略），
依赖必须随包上传：

- `cloudbase/package.json` 的 `dependencies` 是唯一运行时依赖源，函数目录不声明依赖、不安装依赖
- `scripts/build/build-functions.mjs` 遍历 `cloudfunctions/*`，为每个函数产出 `dist/<函数名>/`：
  `index.js`（CJS）+ 最小 `package.json` + 单函数 `cloudbaserc.json`（`installDependency: false`）
- 产物中 `require` 到的外部包（当前仅 `@cloudbase/js-sdk`）由构建期按真实依赖树 dereference
  复制到 `dist/<函数名>/node_modules`；`pg` 等非 external 包由 esbuild 内联进 `index.js`，不进 `node_modules`。
  类型包（`@types/*`）与 Node 内置模块不参与复制；同名依赖解析到不同真实路径或无法解析时构建直接失败，
  不做有损扁平化
- 复制时剔除运行时不会加载的内容：`*.d.ts`、`*.md`、`*.txt`、`*.map` 与 `test/`、`tests/`、
  `__tests__/`、`examples/`、`docs/` 目录（当前从 16.06 MiB 降到 15.09 MiB）；
  **不删除任何依赖包**——SDK 存在动态 `require`（曾因缺 `@cloudbase/signature-nodejs` 在运行期报错），
  删包只会在线上才暴露问题
- `cloudbaserc.json` 由构建脚本**自动生成**：遍历 `cloudfunctions/*` 中含 `index.ts` 的目录；
  手工改动会在下次 `build` 时被覆盖。`envVariables` 中若残留 `{{env.*}}` 模板，构建直接失败。
  根配置只含函数清单与 `handler`（固定 `index.main`），**不写 `envVariables`**——环境变量由
  `dist/<函数名>/cloudbaserc.json`（构建期展开、不入版本库）提供，避免真实主密钥进入版本库
- 新增函数须在 `scripts/build/build-functions.mjs` 的 `functionEnvAllowList` 登记环境变量白名单
  （无环境变量的函数填 `[]`），否则构建失败；部署清单自动同步
- 源码 `cloudfunctions/*/src` 不进入部署包
