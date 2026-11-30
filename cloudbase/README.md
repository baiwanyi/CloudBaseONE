# 微信公众号 API 中转平台（cloudbase）

把 VSCode 插件对微信开放平台的直连改为「云端统一中转」：固定出口 IP、access_token 云端唯一持有、
AppSecret 只存云端密文。对外形态是 **12 个平台端点 + 57 个业务动作**，业务动作通过 `/v1/invoke` 单入口复用。

本目录是**独立 Node 包**，不纳入根 `pnpm-workspace.yaml`，云函数依赖不会污染插件依赖树。

## 目录

```
cloudbase/
├── cloudfunctions/               # 各云函数（目录约定与新增步骤见下文「云函数规范」）
│   ├── wechat/                   # 业务函数：index.ts + types.ts + lib/*.ts（17 个模块）
│   └── health/                   # 健康检查：index.ts + server.ts + scf_bootstrap（HTTP 形态）
├── skills/cloudfunctions/         # 云函数模板技能：SKILL.md + templates/（registry.json 与模板本体）
├── shared/                       # 对外契约层：响应包络、错误归一、结构化请求日志
├── dist/                         # 部署产物：<函数名>/{index.js,package.json,cloudbaserc.json,node_modules}，不入版本库
├── middleware/                   # 云函数共享 HTTP 中间件（源码模块，构建时内联进各函数）
└── scripts/                      # 管理端脚本（运维本机运行，以服务端密据直连数据库）

__tests__/cloudbase/              # 云函数测试统一放在根测试目录下
├── unit/                         # 单元测试（不连库、不加载真实 SDK）
├── integration/                  # 集成测试（连测试 envId + 本地 mock 上游）
└── stubs/                        # 单元测试用的 SDK 桩
```

分层边界：`middleware/` 只做 HTTP 传输（不感知业务包络、不读环境变量），`shared/` 只做跨函数
共用能力（包络形状、错误归一、结构化日志、契约版本、平台配置探针，无 I/O），业务规则与配置
解析留在各函数的 `lib/`。函数之间不得相互引用，共用能力一律上收到 `shared/`。

> 测试放在根 `__tests__/` 是为了全仓只有一处测试入口；但云函数测试的运行环境与宿主不同
> （需要 `@cloudbase/js-sdk` 的桩、集成测试需串行），因此仍由 `cloudbase/vitest*.config.mts`
> 独立运行，根 `vitest.config.mts` 与根 `tsconfig.json` 都排除了 `__tests__/cloudbase/**`。

`middleware/` 是云函数共用的 HTTP 层源码模块（入口工厂、请求解析、统一响应、守卫链、路由表），
接入方式、选项与依赖说明见 [`middleware/README.md`](./middleware/README.md)。

## 云函数规范

每个函数是一个独立子目录，**必须包含 `index.ts` 作为事件入口**，由 `scripts/build-functions.mjs`
统一打包为 `dist/<函数名>/` 并逐个部署；新增函数的完整步骤见本节末尾的 checklist。

### 现有函数

| 目录 | 形态 | 职责 | 依赖 |
|------|------|------|------|
| `wechat/` | HTTP（Web 函数） | 公众号 API 中转：12 个平台端点 + 57 个业务动作（`/v1/invoke` 单入口） | 数据库、微信上游 |
| `health/` | HTTP（Web 函数） | 独立健康检查：`GET /health`，报存活、配置就绪与契约版本 | 无数据库，不引用其它函数 |

模板不在本目录：`skills/cloudfunctions/templates/<模板 id>/` 存放模板本体，`skills/cloudfunctions/templates/registry.json` 是注册表，
统一由 `scripts/template.mjs` 生成与校验（见下文「模板管理」与 [`skills/cloudfunctions/SKILL.md`](./skills/cloudfunctions/SKILL.md)）。

### 三层边界

新增代码前先判断它属于哪一层，跨层放置会导致部署包膨胀或循环依赖：

| 层 | 位置 | 放什么 | 不放什么 |
|----|------|--------|----------|
| HTTP 传输层 | `middleware/` | 事件归一、请求解析、统一响应头、守卫链、路由、安全原语 | 业务包络、业务错误码、任何 `process.env` 读取 |
| 对外契约层 | `shared/` | 六字段包络、错误归一器、结构化日志、契约版本、平台配置探针、构建期动作快照 | 业务规则、I/O、配置解析 |
| 函数自身 | `cloudfunctions/<函数名>/` | 配置解析（唯一读 env 的地方）、存储访问、业务规则、动作表 | 重复实现中间件已有的能力 |

`middleware` 与 `shared` **不得反向 import 任何函数模块**；**函数之间不得相互引用**——需要跨函数
共用的能力一律上收到 `shared/`（契约版本 `shared/contract.ts`、平台配置探针 `shared/config-probe.ts`）；
确实无法共享的字段直接从响应里移除。该约束由 `check:standards` 的「函数间隔离」项自动校验。

**跨函数共享用构建期快照**：需要其它函数的数据（如 `wechat` 的动作清单）不通过 import 共享，而是由
`build-functions.mjs` 在构建期读取源表后生成 `shared/action-manifest.ts`，只导出动作名与方法；
快照随每次构建重写，不会与源表漂移，CI 用 `git diff --exit-code` 校验是否已提交。

### 命名规范

- 目录名：小写单词，与对外路径一致（`wechat` → `/wechat`）；下划线开头保留给模板与草稿。
- 入口文件固定 `index.ts`（导出 `main`）；HTTP 直连入口固定 `server.ts`；启动脚本固定 `scf_bootstrap`。
  启动脚本统一按 `set -euo pipefail` + `export PORT=9000` + `cd "$(dirname "$0")"` + `exec node server.js`
  编写（参考 `cloudfunctions/health/scf_bootstrap`）：`exec` 让 SIGTERM 直达 node，日志批量刷出才有机会完成。
- 业务模块放 `lib/`，文件名 camelCase（`ipGuard.ts`、`wechatErrorCodes.ts`）。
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

一律用 `shared/envelope.ts` 的 `okEnvelope` / `failEnvelope` / `internalEnvelope` 构造，禁止手写响应对象。
请求侧由 `middleware` 统一归一为 `CloudFunctionRequest`（方法、路径、头、query、body 字节数与摘要、来源 IP）。

### 错误处理

1. 归一入口唯一：`createHttpFunction` 的 `normalizeError`，用 `createEnvelopeNormalizer` 包装，保证**永不抛出**
   （否则平台会返回非包络的 500）。
2. 分层语义：解析层抛 `HttpInputError`（400/405 语义）；业务层抛自带错误类型，由 `mapError` 映射为业务错误码
   与 HTTP 状态；一切未识别异常走 `internalEnvelope`（`INTERNAL_ERROR`）。
3. 文案中文、不泄露内部细节：不返回堆栈、上游英文 `errmsg`、密钥或环境 ID。
4. 上游业务错误走 HTTP 200 + `ok:false`（`meta` 保留尝试次数）；仅传输/准入层失败用 4xx/5xx。

### 日志

- 轻量函数：`shared/request-log.ts` 的 `createConsoleRequestLogger('<scope>')`，在 `onCompleted` 输出单行 JSON，
  字段固定 `requestId / status / ok / durationMs / errorCode`。
- 需要审计与批量落库的函数自行实现（见 `cloudfunctions/wechat/lib/logger.ts`），规则是**先入队后批量刷出**，
  落在响应之后，不增加请求延迟。
- 文本统一经 `sanitizeText` 脱敏截断；**禁止**写入请求体、请求头、令牌、AppSecret、环境变量取值与完整 IP 名单。

### 新增函数 checklist

- [ ] `pnpm --dir cloudbase run template scaffold <函数名>` 生成目录（自动改写 `name`、`PATH_PREFIX` 与日志 scope）
- [ ] 在 `cloudbase/tsconfig.json` 的 `include` 加入新函数目录
- [ ] 配置读取收敛到 `lib/config.ts`，入口不直接读 `process.env`
- [ ] 响应全部经 `okEnvelope` / `failEnvelope` / `internalEnvelope` 构造
- [ ] `normalizeError` 用 `createEnvelopeNormalizer` 包装并确认不会抛
- [ ] 在 `onCompleted` 记录请求日志（轻量用 console，重型用批量落库）
- [ ] `pnpm --dir cloudbase run check:standards` 通过（8 项规则，见「门禁与 CI」）
- [ ] 补单测，`test` / `typecheck` / `lint` 全绿
- [ ] `build` 后 `node scripts/verify-bundle.mjs` 通过
- [ ] 本函数目录下的 `README.md` 写明接口、配置项与限制

### 模板管理

模板本体在 `skills/cloudfunctions/templates/<模板 id>/`，元数据登记在 `skills/cloudfunctions/templates/registry.json`，由 `scripts/template.mjs` 统一读写：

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
[`skills/cloudfunctions/SKILL.md`](./skills/cloudfunctions/SKILL.md)。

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

### 构建产物：代码压缩

产物按生产标准压缩：esbuild `minify: true` + `keepNames: true`——后者保留函数与类名，
使云端堆栈与日志仍能定位到具体实现。当前规模下压缩效果：

| 产物 | 压缩前 | 压缩后 | gzip（仅报告） |
|------|--------|--------|------|
| `wechat/index.js` | 384.6 KiB | 308.7 KiB | 78.2 KiB |
| `health/index.js` | 18.0 KiB | 10.7 KiB | 4.0 KiB |
| `health/server.js` | 20.3 KiB | 11.9 KiB | 4.4 KiB |

gzip 数字只在构建日志与包自检里做体积报告，**不生成 `.js.gz` 文件**：云函数入口必须是 `.js`
（Node 直接执行），平台上传自带压缩，额外副本既不会被加载也没有传输收益。

线上排障需要可读堆栈时，可临时把 `build-functions.mjs` 的 `minify` 关掉重新构建部署，
排查完再恢复。

### .env 自动初始化

首次运行 `build` 或 `deploy` 时，`scripts/prepare-env.mjs` 会：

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
- `scripts/build-functions.mjs` 遍历 `cloudfunctions/*`，为每个函数产出 `dist/<函数名>/`：
  `index.js`（CJS）+ 最小 `package.json` + 单函数 `cloudbaserc.json`（`installDependency: false`）
- 产物中 `require` 到的外部包（当前仅 `@cloudbase/js-sdk`）由构建期按真实依赖树 dereference 复制到
  `dist/<函数名>/node_modules`；类型包（`@types/*`）与 Node 内置模块不参与复制；同名依赖解析到不同
  真实路径时构建直接失败，不做有损扁平化
- 复制时剔除运行时不会加载的内容：`*.d.ts`、`*.md`、`*.txt`、`*.map` 与 `test/`、`tests/`、
  `__tests__/`、`examples/`、`docs/` 目录（当前从 16.06 MiB 降到 15.09 MiB）；
  **不删除任何依赖包**——SDK 存在动态 `require`（曾因缺 `@cloudbase/signature-nodejs` 在运行期报错），
  删包只会在线上才暴露问题
- `cloudbaserc.json` 由构建脚本**自动生成**：遍历 `cloudfunctions/*` 中含 `index.ts` 的目录；
  手工改动会在下次 `build` 时被覆盖。`envVariables` 中若残留 `{{env.*}}` 模板，构建直接失败
- 新增函数零配置：只需建目录并写 `index.ts`，部署清单自动同步
- 源码 `cloudfunctions/*/src` 不进入部署包

## 批量部署

```bash
cd cloudbase
tcb login                         # 首次或凭证过期时
pnpm run deploy                   # prepare-env → build → 自检 → 逐函数部署
```

部署脚本先执行部署包自检（`scripts/verify-bundle.mjs`）：结构、依赖声明、配置展开、
外部依赖随包携带、以及在临时目录加载产物导出 `main`；任一项失败即中止，**不上传任何函数**。
自检也可以单独运行，本地无 envId 时用 `--allow-empty-env-id` 只校验产物本身：

```bash
node scripts/verify-bundle.mjs                     # 严格：envId 必须已配置
node scripts/verify-bundle.mjs --allow-empty-env-id
```

自检通过后逐个进入 `dist/<函数名>/` 执行
`fn deploy <函数名> --dir . --force --install-dependency false --yes`；串行避免同名函数并发覆盖，
任一函数失败整体退出码非 0。地域与登录凭证由 `tcb env use` / `tcb login` 管理，不写入本仓库配置文件。

## 部署步骤

### 1. 固定出口 IP（不可跳过）

云函数绑定 VPC 后默认无法访问公网，必须经 NAT 网关出网（这是最常见的配置遗漏，表现为全部超时）。

1. 创建 VPC 与子网（与云函数同地域，固定华南）
2. 购买 NAT 网关（小型规格），绑定子网
3. 申请 EIP，绑定 NAT 网关
4. 云函数配置「网络访问 → 私有网络」，选择该 VPC/子网
5. 部署临时函数访问 `https://ifconfig.me`，确认返回该 EIP（`scripts/verify-egress.ts`）
6. 公众号后台填入该 EIP，此后不再改动

### 2. 集合与索引（11 个）

创建下列集合，字段口径以方案 5.4「关键字段定义」为准。所有集合权限设为「仅管理端可读写」，
禁止客户端 SDK 直连。

| 集合 | 索引与 TTL |
|------|------------|
| `wx_clients` | 主键 `_id` = clientId；组合索引 `group + status` |
| `wx_pairings` | 主键 `_id` = sha256(code)；TTL 索引 `expireAt` |
| `wx_sessions` | 主键 `_id` = sha256(sessionToken)；TTL `expireAt`；唯一索引 `refreshHash`；组合 `clientId + status` |
| `wx_accounts` | 主键 `_id` = 别名；唯一索引 `appid` |
| `wx_tokens` | 主键 `_id` = appid（`version` 供抢刷新权 CAS） |
| `wx_nonces` | 主键；TTL `expireAt` |
| `wx_idempotency` | 主键；TTL `expireAt`；组合 `status + createdAt` |
| `wx_quota` | 主键 `clientId:日期:档位`；TTL 35 天 |
| `wx_ip_guard` | 主键 = sha256(`ip:v1:` + IP)；TTL `expireAt` |
| `wx_circuits` | 主键 `account:动作范围`；无 TTL |
| `wx_request_logs` | 主键；TTL 30 天；组合 `clientId + createdAt`；`eventType` |

> 上线前先手工写入一条 `allow`（自家出口 IP），避免部署期误封。

### 3. 环境变量

`CLOUDBASE_*` 为平台通用参数，`WECHAT_*` 为微信业务参数。云函数内用 SDK 的
`SYMBOL_CURRENT_ENV` 自动识别当前环境，无需注入 `CLOUDBASE_ENV_ID`；该变量只在运维模式下必填。

| 变量 | 必填 | 默认 | 说明 |
|------|------|------|------|
| `CLOUDBASE_ENV_ID` | 仅运维模式 | — | 环境 ID；云函数侧由 `SYMBOL_CURRENT_ENV` 自动识别 |
| `CLOUDBASE_MASTER_KEY` | 是 | — | 32 字节 base64（`openssl rand -base64 32`） |
| `CLOUDBASE_MASTER_KEY_NEXT` | 否 | — | 轮换期的新密钥，解密时按「当前 → 下一个」顺序尝试 |
| `CLOUDBASE_SIGNATURE_WINDOW` | 否 | 300 | 签名时间窗（秒） |
| `CLOUDBASE_TIMEOUT_MS` | 否 | 8000 | 默认上游超时 |
| `WECHAT_UPLOAD_TIMEOUT_MS` | 否 | 45000 | 上传类超时 |
| `CLOUDBASE_MAX_BODY_BYTES` | 否 | 5767168 | 整个请求体上限（5.5 MiB） |
| `WECHAT_MAX_MEDIA_BYTES` | 否 | 4194304 | `file` 解码后的原始文件上限（4 MiB） |
| `WECHAT_TOKEN_EARLY_REFRESH_SECONDS` | 否 | 300 | Token 提前刷新窗口（秒） |
| `WECHAT_TOKEN_MODE` | 否 | `standard` | `standard` / `stable` |
| `CLOUDBASE_REFRESH_LOCK_TIMEOUT_MS` | 否 | 15000 | 刷新权时效 |
| `CLOUDBASE_LOG_RETENTION_DAYS` | 否 | 30 | 日志保留天数 |
| `CLOUDBASE_MAX_ATTEMPTS` | 否 | 3 | 最大尝试次数 |
| `WECHAT_API_ORIGIN` | 否 | `https://api.weixin.qq.com` | 上游基址（仅测试环境改动） |
| `CLOUDBASE_CORS_ORIGINS` | 否 | 空 | 跨域来源白名单，逗号分隔的精确来源；留空关闭 CORS，禁止 `*` |
| `CLOUDBASE_CLIENT_IP_FIELD` | 否 | — | **T-38 待定**：网关注入的来源 IP 字段名，留空时按内建候选探测 |
| `CLOUDBASE_OPS_MODE` | 否 | false | **仅管理端脚本**：置 1 时才读取 `TENCENTCLOUD_SECRETID/SECRETKEY` 以在环境外直连数据库 |

### 4. 云函数配置

| 项 | 值 |
|----|-----|
| 名称 | `wechat` |
| 地域 | 华南（广州），与微信服务器同区域；VPC/NAT/EIP 必须同地域 |
| 运行时 | Node.js 24.11（CJS 加载） |
| 内存 / 超时 | 1024 MB / 60 s |
| 最小实例数 | 建议先设 0，观察一周冷启动频率后再定 |
| 最大实例数 | 平台支持则限为 2——实例内令牌桶与 IP 计数按实例数放大 |

### 5. 运行形态与 HTTP 访问

新增函数按产物是否含 `scf_bootstrap` 判定形态：不含 → Event（`tcb fn invoke` 或 SDK `callFunction` 调用）；
含 → HTTP（Web 函数，需要 URL 直连）。两种形态共用同一份业务代码，差异只在入口：

| 函数 | 形态 | 入口 | 说明 |
|------|------|------|------|
| `health` | HTTP（Web 函数） | `server.js` + `scf_bootstrap` | 无数据库依赖，经 `https://<env>.service.tcloudbase.com/health` 直连，已实测 `200` |
| `wechat` | HTTP（Web 函数） | `server.js` + `scf_bootstrap` | 经 `https://<env>.service.tcloudbase.com/wechat` 直连；数据库凭据用服务端 API Key（`accessKey`），与函数形态无关，已实测 401 与真实查库 |

构建时若函数目录存在 `server.ts`，会额外产出 `server.js` 并强制要求 `scf_bootstrap`；
部署脚本按「产物含 `scf_bootstrap` 且函数不存在」判定首次创建，只有首次才传 `--httpFn --path /<函数名>`，
后续更新不带该参数（重复传会因路径已被占用而报错，此时代码其实已更新）。

函数类型在创建时锁定，Event ↔ HTTP 只能删除重建。`wechat` 曾因「Web 形态缺凭据」误判回退为 Event，
接入 API Key 后确认两种形态都不注入临时凭据、问题与形态无关，已删除重建为 HTTP 型。
另外，首次由 `--httpFn` 创建的路由可能被建成 `SCF` 类型，需用 `routes edit` 校正为
`WEB_SCF + $LATEST + enablePathTransmission`（与 `health` 一致），否则存在按事件模式转发的隐患。

### 6. 网关路由管理

路由挂在**通配域名 `*`** 下，而不是默认域名 `<envId>-<appid>.<region>.app.tcloudbase.com` 本身，
因此增删改都必须以 `*` 作为 domain：

```bash
tcb routes list -e <envId>
tcb routes delete '*' -e <envId> -p /wechat
tcb routes add -e <envId> -d '{"domain":"*","routes":[{"path":"/wechat","upstreamResourceType":"WEB_SCF","upstreamResourceName":"wechat","upstreamResourceVersion":"$LATEST","enablePathTransmission":true}]}'
tcb routes edit -e <envId> -d '{"domain":"*","routes":[{"path":"/wechat","enable":false}]}'
```

把默认域名当作 domain 传入时，CLI 会报「地域校验失败」而不是「路由不存在」，这是 3.9.5 的
误导性错误，不代表路由还在或环境地域不对——用 `*` 即可正常删除。

当前路由表：

| 路由 | 上游 | 版本 | 透传 | 状态 |
|------|------|------|------|------|
| `/health` | `health`（WEB_SCF） | `$LATEST` | Enable | 启用 |
| `/wechat` | — | — | — | 已删除 |

路由变更后若仍返回旧状态（如已删路由仍报 `GATEWAY_ROUTE_DISABLED`），是默认域名走 CDN
（`AccessType: CDN`）的边缘缓存未过期，等待缓存过期或刷新 CDN 即可，配置层面已生效。

## 管理端脚本

脚本以服务端密据直连数据库，只在运维本机运行。运行前需设置：

```bash
export CLOUDBASE_ENV_ID=<envId>
export CLOUDBASE_MASTER_KEY=<base64>
export CLOUDBASE_OPS_MODE=1
export TENCENTCLOUD_SECRETID=<secretId>
export TENCENTCLOUD_SECRETKEY=<secretKey>
```

| 脚本 | 用途 |
|------|------|
| `scripts/encrypt-secret.ts` | 输出 `v1:iv:tag:data` 密文 |
| `scripts/init-data.ts` | 写入应急 / 脚本用客户端与公众号账号 |
| `scripts/issue-pairing-code.ts` | 生成一次性配对码（只显示一次） |
| `scripts/revoke-device.ts` | 停用设备并吊销其全部会话 |
| `scripts/resolve-idempotency.ts` | 人工核对后处置超时的幂等占位 |
| `scripts/verify-egress.ts` | 验证出口 IP（M1 临时使用，验证后删除） |

每次运行都会向 `wx_request_logs` 写一条 `eventType: 'audit'` 记录。

## 门禁与 CI

本地一条命令跑完整门禁（CI 与它同链路）：

```bash
pnpm --dir cloudbase run check:standards   # 规范自检：目录结构/配置收口/包络构造/共享层边界/模板/命名/函数间隔离/清单有效性
pnpm --dir cloudbase run typecheck
pnpm --dir cloudbase run lint
pnpm --dir cloudbase run test
pnpm --dir cloudbase run build
node cloudbase/scripts/verify-bundle.mjs --allow-empty-env-id
```

`.github/workflows/cloudbase-ci.yml` 在 `cloudbase/**` 或 `__tests__/cloudbase/**` 变更时依次执行上述步骤，
只做只读校验、不做部署；目录约定、命名、契约与新增步骤见上文「云函数规范」。

`check:standards` 共 8 项规则：目录结构、配置收口、包络构造、共享层边界、模板规范、目录命名、
函数间隔离、清单有效性。其中「清单有效性」要求 `package.json` 可被严格 `JSON.parse`（**不得带 UTF-8 BOM**）、
非模板目录的 `name` 与目录名一致、`main` 若声明必须指向真实存在的文件——BOM 会让解析直接抛错，
死链则说明沿用了旧产物布局。

「`process.env` 只能出现在 `lib/config.ts`」另由 ESLint 的 `no-restricted-syntax` 在编辑器与 CI 双重拦截
（`cloudfunctions/**` 与 `middleware/**` 生效；`sdk/` 的 `NODE_ENV` 判定与 `scripts/` 运维脚本为既定例外）。

## 测试

- **单元测试**：`pnpm --dir cloudbase run test`。不连库、不加载真实 SDK（`vitest.config.mts` 把
  `@cloudbase/js-sdk` alias 到 `__tests__/cloudbase/stubs/js-sdk.ts` 的桩）。SDK 的 Node 入口会拉起
  tus / proper-lockfile / graceful-fs 依赖链，在测试进程内加载会与运行时冲突。
- **集成测试**：先设 `CLOUDBASE_TEST_ENV_ID` 指向**独立测试环境**，再
  `pnpm --dir cloudbase run test:integration`。未设置该变量时全部用例跳过，避免误连生产库。
  本地 mock 上游由 `__tests__/cloudbase/integration/mock-wechat.ts` 提供，可编排错误码、延迟、读超时、二进制与非 JSON。
- **只能人工确认的项**：出口 IP 连续 24 小时无 `40164`、二维码与素材图片渲染、57 个动作的实际表现、
  续期是否无感、网关能力四项实测、设备绑定 UI 的交互——按项目约定由用户手工验证，不通过截图代验。

## 已知限制

- 超过 4 MiB 的素材本期不交付，超限直接返回 413 并提示压缩（云存储直传通道待单独立项）。
- 若公众号另有第三方工具刷新 Token，云端持有的值仍会被顶掉，平台只能检测并告警。
- 限流与 IP 计数为实例级，多实例时阈值按实例数放大；熔断状态落库，不受此影响。
- 数据库不可用时会启用 60 秒只读缓存兜底：只读请求可继续，写请求一律拒绝，期间无法确认会话是否刚被吊销。
- 平台**不向函数注入临时凭据**（Event 与 Web 形态均如此，实测 `TENCENTCLOUD_SECRETID/SECRETKEY/SESSIONTOKEN`
  均不存在）；数据库访问必须依赖服务端 API Key（`CLOUDBASE_APIKEY`），该密钥需人工创建与定期轮换。
- 函数类型创建后锁定，Event ↔ HTTP 只能删除重建；首次由 `--httpFn` 建出的路由可能被建成 `SCF` 类型，
  需用 `routes edit` 校正为 `WEB_SCF + $LATEST + 透传`。
