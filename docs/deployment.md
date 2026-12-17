# 部署手册

本文覆盖批量部署、出口 IP、集合与索引、环境变量、函数配置、运行形态与网关路由。

## 批量部署

```bash
cd cloudbase
tcb login                         # 首次或凭证过期时
pnpm run deploy                   # prepare-env → build → 自检 → 逐函数部署
```

部署脚本先执行部署包自检（`scripts/build/verify-bundle.mjs`）：结构、依赖声明、配置展开、
外部依赖随包携带、以及在临时目录加载产物导出 `main`；任一项失败即中止，**不上传任何函数**。
自检也可以单独运行，本地无 envId 时用 `--allow-empty-env-id` 只校验产物本身：

```bash
node scripts/build/verify-bundle.mjs                     # 严格：envId 必须已配置
node scripts/build/verify-bundle.mjs --allow-empty-env-id
```

自检通过后逐个进入 `dist/<函数名>/` 执行
`fn deploy <函数名> --dir . --force --install-dependency false --yes`；串行避免同名函数并发覆盖，
任一函数失败整体退出码非 0。地域与登录凭证由 `tcb env use` / `tcb login` 管理，不写入本仓库配置文件。

## 1. 集合与索引

设备鉴权集合由 cloudbase 函数管理，统一放在公共设置 `SHARED_COLLECTIONS`（`cb_*`）。
函数访问集合时若尚未创建会先执行创建，无需手工预建；
索引与 TTL 仍按下列口径配置。所有集合权限设为「仅管理端可读写」，禁止客户端 SDK 直连。

### cloudbase 函数管理的集合

| 集合 | 归属 | 索引与 TTL |
|------|------|------------|
| `cb_clients` | 共用 | 主键 `_id` = clientId；组合索引 `group + status` |
| `cb_pairings` | 共用 | 主键 `_id` = sha256(code)；TTL 索引 `expireAt` |
| `cb_sessions` | 共用 | 主键 `_id` = sha256(sessionToken)；TTL `expireAt`；唯一索引 `refreshHash`；组合 `clientId + status` |
| `cb_nonces` | 共用 | 主键；TTL `expireAt` |
| `cb_accounts` | cloudbase 专属 | 主键 `_id` = 别名；唯一索引 `appid` |
| `cb_request_logs` | cloudbase 专属 | 主键 = requestId；TTL 30 天；组合 `clientId + createdAt`；`eventType` |
| `cb_access_rules` | cloudbase 专属 | 配置单 `_id = access-control-config`；规则项 `_id = access-rule-<sha256(value)>`、`kind = rule`、按 `priority` 升序读取；文档 ID 不含冒号（CloudBase 约束） |
| `cb_usage` | cloudbase 专属 | 主键 `_id = current`；仅管理端读写；保存 15 分钟用量快照 |
| `cb_meta` | cloudbase 专属 | 主键 `_id = cloudbase-platform`；平台元数据 |

### wechat 函数管理的集合

| 集合 | 归属 | 索引与 TTL |
|------|------|------------|
| `wx_accounts` | wechat 专属 | 主键 `_id` = 账号别名；唯一索引 `appid`；`status` |
| `wx_tokens` | wechat 专属 | 主键 `{appid}_{access_token\|jsapi_ticket}`；`expiresAt` |
| `wx_replies` | wechat 专属 | 主键 `{alias}_reply_{随机}`；组合 `account + enabled + priority` |
| `wx_events` | wechat 专属 | 主键 `msg_{MsgId}` 或派生摘要；TTL 30 天（`expireAt` 条件删除） |
| `wx_audit_logs` | wechat 专属 | 主键 = requestId；TTL 30 天 |
| `wx_users` | wechat 专属 | 主键 `{appid}_{openid}`；组合 `appid + lastMsgAt` |
| `wx_meta` | wechat 专属 | 主键 `wechat-platform`；平台元数据 |

集合在首次访问时自动创建，无需手工预建；审计与事件按 `expireAt` 条件删除治理，不依赖平台 TTL。

> 集合名统一由 `packages/runtime/src/shared/collections.ts` 定义。

> 旧设备需执行一次 `CLOUDBASE_OPS_MODE=1 pnpm --dir cloudbase exec tsx scripts/ops/backfill-device-actions.ts`，
> 追加 `cloudbase.*` 动作权限；不执行则说明旧设备无法读取云开发信息。

## 3. 环境变量

`.env.example` 只保留必须注入云函数的参数；其它可选参数由代码默认值生效，不再写入部署模板。
云函数是长驻进程，无法从事件推断环境，SDK 的 `SYMBOL_CURRENT_ENV` 不可依赖，
因此**部署模板会注入 `CLOUDBASE_ENV_ID`**；运维脚本在环境外运行时必须显式设置。

| 变量 | 必填 | 默认 | 说明 |
|------|------|------|------|
| `CLOUDBASE_ENV_ID` | 是 | — | 环境 ID；构建期展开进函数环境变量，运维脚本手工设置 |
| `CLOUDBASE_APIKEY` | 是 | — | 服务端 API Key，注入后作为 SDK 的 `accessKey`；平台不向函数注入临时凭据，数据库访问全靠它 |
| `CLOUDBASE_REGION` | 是 | — | 地域；Web 函数是长驻进程，SDK 无法从事件推断，必须显式注入（SCF 保留 `TENCENTCLOUD_*` 前缀，故不用该名） |
| `CLOUDBASE_MASTER_KEY` | 是 | — | 32 字节 base64（`openssl rand -base64 32`） |
| `CLOUDBASE_MASTER_KEY_NEXT` | 否 | — | 轮换期的新密钥，解密时按「当前 → 下一个」顺序尝试 |
| `CLOUDBASE_OPS_MODE` | 否 | false | **仅管理端脚本**：置 1 时才读取 `TENCENTCLOUD_SECRETID/SECRETKEY` 以在环境外直连数据库 |

按函数裁剪：`health` 只注入它实际读取的主密钥与其轮换值；
`cloudbase` 注入设备鉴权与云开发信息共用的地域、环境 ID、数据库 API Key 与主密钥；
`wechat` 额外注入 `WECHAT_MASTER_KEY`（加密账号凭据）与 `WECHAT_ADMIN_KEY`（管理面 Bearer），
两者都必填，缺失即中止构建；`WECHAT_MASTER_KEY_NEXT` / `WECHAT_ADMIN_KEY_NEXT` 为轮换槽，可选。
管理 API 临时凭据由宿主经 CLI 登录态现取现传，不写入函数配置。
签名窗口 `CLOUDBASE_SIGNATURE_WINDOW` 不注入，由 `cloudfunctions/health/lib/config.ts` 使用代码默认值。
白名单在各函数 `function.config.ts` 的 `envKeys`，新增函数或读取项必须显式登记，否则构建失败。

## 4. 云函数配置

| 项 | 值 |
|----|-----|
| 名称 | `cloudbase` / `health` |
| 地域 | 华东（上海，`ap-shanghai`） |
| 运行时 | Node.js 24.11（CJS 加载） |
| 内存 / 超时 | 1024 MB / 60 s |
| 最小实例数 | 建议先设 0，观察一周冷启动频率后再定 |

## 5. 运行形态与 HTTP 访问

函数形态由 `function.config.ts` 的 `triggers` 决定：声明 http 触发 → 构建期生成 `server.js` 与 `scf_bootstrap`
（HTTP/Web 函数，可 URL 直连）；否则为 Event 形态（`tcb fn invoke` 或 SDK `callFunction` 调用）。
两种形态共用同一份业务代码，差异只在入口：

| 函数 | 形态 | 入口 | 说明 |
|------|------|------|------|
| `health` | HTTP（Web 函数） | `server.js` + `scf_bootstrap` | 无数据库依赖，经 `https://<env>.service.tcloudbase.com/health` 直连，已实测 `200` |
| `cloudbase` | HTTP（Web 函数） | `server.js` + `scf_bootstrap` | 经 `/cloudbase` 路由承载全部 HTTP API：`/cloudbase/device/auth.*` 设备鉴权、`GET /cloudbase/info` 用量查询；根路径 POST body 的 `action=pairingCode.issue` 签发配对码、`action=platform.init` 初始化集合，均以服务端 API Key 凭据鉴权 |

构建时若 `function.config.ts` 声明了 http 触发，会自动产出 `server.js` 并生成 `scf_bootstrap`；
部署脚本按「产物含 `scf_bootstrap`」判定 Web 形态。`--httpFn` 只在函数首次创建时传（形态创建后锁定），
`--path` 只在路由未占用时传，两者独立判定：函数被删但路由残留时不会因重复建路径而失败。

函数类型在创建时锁定，Event ↔ HTTP 只能删除重建。首次由 `--httpFn` 创建的路由可能被建成 `SCF` 类型，
部署脚本在每次部署后校验 Web 路由为 `WEB_SCF + enablePathTransmission` 且上游指向同名函数，
缺失则补建、类型漂移则校正，避免按事件模式转发的隐患。路由版本接受 `$LATEST` 或平台默认（`$DEFAULT`）：
`routes edit` 无法补写原本缺失的版本字段，单版本函数两者等价。

构建期生成的 Web 入口复用 `index.ts` 的 `main`，所有函数共用同一份业务逻辑；
配对码签发与平台初始化均由服务端 API Key 常量时间比较保护，集合初始化不再依赖 CLI 数据库权限。
旧的 `/device-auth`、`/cloudbase-info` 路由不再由脚本接管，
需按第 6 节手工删除。首次上线需删除云端旧的 `device-auth`、`cloudbase-info`、`pairing-code-issuer`
三个函数，否则它们仍占用配置与日志资源。

### 定时触发器（仅云函数 V1 / SCF 后端）

Event 函数可在 `function.config.ts` 的 `triggers` 中声明定时触发器：

```ts
triggers: [{ type: 'timer', name: 'jobs-every-minute', schedule: '0 */1 * * * * *' }]
```

- `name` 为平台触发器名称：1–60 位字母、数字、下划线或连字符，同一函数内唯一；
- `schedule` 为 cron 表达式（平台 7 段格式），非空且不超过 128 字符；
- http 函数不支持声明 timer 触发器，构建期直接拒绝；
- 构建时 timer 触发器以 `{ name, type: 'timer', config: schedule }` 写入根 `.cloudbase/cloudbaserc.json` 的 `functions[].triggers`，函数级 cloudbaserc 不写该字段。

部署脚本对每个部署成功的 Event 函数同步定时触发器：

1. `tcb fn detail <fn> -e <envId> --json` 静默查询现有触发器（详情含环境变量，输出不回显、不落日志）；
2. 与期望对比：一致的保留；配置已移除或 cron 变更的删除；缺失或变更后的创建；
3. 平台没有更新触发器 API，cron 变更采用先删后建；删除失败时跳过同名创建；
4. 只管理 `Type=timer` 的触发器，不触碰其它类型；同步失败计入该函数部署结果（退出码非零），不中断其余函数。

`--dry-run` 只打印期望触发器与命令模板，不做云端查询。

**云函数 V2（`Functions.Backend=cbf`）不支持定时触发器**：官方文档《[云函数 V2 说明](https://docs.cloudbase.net/cloud-function/v2)》将“定时触发器”列为暂不支持能力，替代做法为“使用云托管实现定时任务”。真机核对（环境 `Backend=cbf`）：`tcb fn trigger create` 报“未找到指定的函数”，`cbf deploy` 会在触发器同步阶段失败。因此 CBF 环境不要在 `function.config.ts` 中声明 `timer` 触发器，改用以下调度方式：

- **PostgreSQL 环境：`pg_cron + tencentdb_scf`**（推荐，见 `docs/PostgreSQL.md` 第 11 节）。`tencentdb_scf` 扩展通过 SQL 向云函数网关 `/v1/functions/<函数名>` 发起 POST（自动注入 `Authorization: Bearer <API Key>`，仅允许 CloudBase 网关域名），`pg_cron` 定时执行调度 SQL；调度函数可构造与 `normalizeTimerEvent` 对齐的 Timer 事件 body，继续复用运行时 `scheduler.ts` 的窗口调度、任务锁与幂等。真机已验证：`tencentdb_scf` 同步/异步调用与 `pg_cron` 每分钟/间隔语法调度均可用（端到端每 5 秒触发云函数并返回 200）；`pg_cron` 调度请使用 5 字段标准 cron 或 `N seconds/minutes/hours/days` 间隔语法，6 字段表达式实测不会触发。
- **云开发工作流定时触发**：支持上海地域，最小间隔 15 分钟，通过“调用云开发资源”节点调用云函数；适合月结、每日清理等低频任务。
- **云托管或外部定时器**：调用云函数 HTTP API `POST https://<envId>.api.tcloudbasegateway.com/v1/functions/<函数名>`（`Authorization: Bearer <API Key>`）或在常驻容器内调度；适合不具备 PG 扩展能力的场景。

## 6. 网关路由管理

路由挂在**通配域名 `*`** 下，而不是默认域名 `<envId>-<appid>.<region>.app.tcloudbase.com` 本身，
因此增删改都必须以 `*` 作为 domain：

```bash
tcb routes list -e <envId>
tcb routes delete '*' -e <envId> -p /cloudbase
tcb routes add -e <envId> -d '{"domain":"*","routes":[{"path":"/cloudbase","upstreamResourceType":"WEB_SCF","upstreamResourceName":"cloudbase","upstreamResourceVersion":"$LATEST","enablePathTransmission":true}]}'
tcb routes edit -e <envId> -d '{"domain":"*","routes":[{"path":"/cloudbase","enable":false}]}'
```

把默认域名当作 domain 传入时，CLI 会报「地域校验失败」而不是「路由不存在」，这是 3.9.5 的
误导性错误，不代表路由还在或环境地域不对——用 `*` 即可正常删除。

当前路由表：

| 路由 | 上游 | 版本 | 透传 | 状态 |
|------|------|------|------|------|
| `/health` | `health`（WEB_SCF） | `$LATEST` | Enable | 启用 |
| `/cloudbase` | `cloudbase`（WEB_SCF） | `$LATEST` | Enable | 启用 |
| `/wechat` | `wechat`（WEB_SCF） | `$LATEST` | Enable | 启用 |

两个 Web 路由的形态、版本与透传由部署脚本在每次部署后校验并自动校正，不需要手工 `routes edit`。

路由变更后若仍返回旧状态（如已删路由仍报 `GATEWAY_ROUTE_DISABLED`），是默认域名走 CDN
（`AccessType: CDN`）的边缘缓存未过期，等待缓存过期或刷新 CDN 即可，配置层面已生效。

## 7. 来源准入管理

云函数入口守卫从 `cb_access_rules` 读取来源规则，在网关之后、鉴权之前判定是否放行。
CloudBase 网关 OPA 策略无法读取 NoSQL，因此封禁决策落在函数入口；规则变更由实例内 60 秒
TTL 缓存承载，管理端写入会主动失效缓存，跨实例最迟一个 TTL 生效。规则读取失败一律放行，
避免数据库抖动造成全站不可用。

管理接口复用根路径 `/cloudbase`，以 `CLOUDBASE_APIKEY` 作为 `credential` 凭据（与配对码签发同一来源），
HTTP 形态只接受 POST，`value` 必须是规范化 IP 或 IPv4 CIDR：

| action | 字段 | 作用 |
|---|---|---|
| `accessControl.config` | `enabled`、`mode`（`whitelist` / `blacklist`） | 切换准入开关与模式 |
| `accessRule.set` | `value`、`priority`、`enabled` | 新增或更新规则 |
| `accessRule.remove` | `value` | 删除规则 |
| `accessRule.list` | — | 回显配置与全部规则 |

白名单模式只放行命中规则的来源，黑名单模式只拒绝命中规则的来源；来源 IP 缺失时不拦截，
由后续鉴权与限流守卫处理。规则只支持精确 IP 与 IPv4 CIDR，IPv6 仅支持精确地址。

请求日志落库到 `cb_request_logs`，主键为 requestId，字段固定为 requestId / status / ok /
durationMs / errorCode / clientIp / clientId / action / method / path / bodyBytes，TTL 30 天；
配对码签发与平台初始化不写日志。云端地域封禁如需启用，须在 CDN 控制台的「区域访问控制」
按白名单勾选中国大陆与港澳台，与此处入口守卫独立生效。
