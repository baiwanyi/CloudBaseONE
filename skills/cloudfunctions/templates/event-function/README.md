# 云函数模板（event-function）

本目录是 `skills/cloudfunctions/templates/registry.json` 中 `id = event-function` 的模板本体，挂在 `skills/cloudfunctions/templates/` 下，
不参与构建与部署（构建脚本只扫描 `cloudfunctions/`）。

推荐用脚手架生成，而不是手工复制：

```bash
pnpm --dir cloudbase run template scaffold <函数名> --template event-function
```

## 接入步骤

1. 生成目录：`pnpm --dir cloudbase run template scaffold <新函数名> --template event-function`
   （等价于复制本目录，并自动改写 `package.json` 的 `name`、`index.ts` 的 `PATH_PREFIX` 与日志 scope）
2. 改 `package.json` 的 `name`（须与目录名一致）；`main` 保持 `index.ts`，不要指向 `dist/` 产物
3. 改 `index.ts` 的 `PATH_PREFIX` 与业务分发；数据形状改为实际字段
4. 业务代码放本目录的 `lib/`，入口只保留「作用域 + 守卫 + 分发 + 错误映射 + 日志」；
   需要读配置时新建 `lib/config.ts` 作唯一收口点（最简实现可参考 `cloudfunctions/health/lib/config.ts`）
5. 在 `cloudbase/tsconfig.json` 的 `include` 增加 `cloudfunctions/<新函数名>/**/*.ts`
6. 补单测（`__tests__/cloudbase/unit/`），跑 `pnpm --dir cloudbase run build` 后
   `node scripts/build/verify-bundle.mjs` 确认产物自检通过
7. 部署：`pnpm --dir cloudbase run deploy`

## 目录约定

```
cloudfunctions/<函数名>/
├── index.ts           # 入口（必需）：createHttpFunction / defineFunction + 业务分发
├── function.config.ts # 部署参数与环境变量唯一来源（name / timeout / memorySize / runtime / triggers / envKeys）
├── lib/               # 业务模块（可选）：config / store / 业务规则，入口不得直接读 env
├── package.json       # name 与目录名一致；main 指向 index.ts（不指向 dist 产物）
├── tsconfig.json      # 与其它函数保持一致，勿单独改口径
└── README.md          # 本函数的接口、配置项与限制说明
```

## 是否需要 HTTP 直连

默认只提供事件调用（`tcb fn invoke` / 客户端 SDK `callFunction`），部署为 **Event** 形态。
需要被 `https://<env>.service.tcloudbase.com/<函数名>` 直接访问时，把 `function.config.ts` 的 `triggers`
改为声明 http 触发即可，**构建期自动生成** `server.js` 与 `scf_bootstrap`，无需手写任何入口文件：

```ts
triggers: [{ type: 'http', path: '/<函数名>' }],
```

生成的 Web 入口复用 `index.ts` 的同一个 `main`；启动脚本固定 `set -euo pipefail` + `export PORT=9000`
+ `cd "$(dirname "$0")"` + `exec node server.js`（`exec` 让 SIGTERM 直达 node，日志批量刷出才有机会完成）。

注意：平台**不向函数注入临时凭据**（Event 与 Web 形态均如此，实测 `TENCENTCLOUD_SECRETID/SECRETKEY/SESSIONTOKEN`
均不存在），访问数据库必须显式提供身份——用服务端 API Key（`CLOUDBASE_APIKEY` 经 `accessKey` 传入
`cloudbase.init`）。因此**带数据库的函数同样可以启用 HTTP 直连**，形态选择只看是否需要 URL 访问，
不再是「有没有数据库依赖」。

完整规范（三层边界、命名、契约、日志、9 项门禁规则）见 `cloudbase/docs/architecture.md` 的「云函数规范」。

## 入口编写的三条硬约束

1. **配置只在一处读**：所有 `process.env` 读取收敛到 `lib/config.ts`，入口与业务模块只消费解析结果。
2. **错误归一不抛**：统一用 `createEnvelopeNormalizer`，`mapError` 内不得做 I/O；未知异常一律走 `internalEnvelope`。
3. **响应形状唯一**：所有分支经 `okEnvelope` / `failEnvelope` / `internalEnvelope` 构造六字段包络，禁止手写响应对象。
