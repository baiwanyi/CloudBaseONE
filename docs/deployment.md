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

## 1. 固定出口 IP（不可跳过）

云函数绑定 VPC 后默认无法访问公网，必须经 NAT 网关出网（这是最常见的配置遗漏，表现为全部超时）。

1. 创建 VPC 与子网（与云函数同地域，固定华东上海 `ap-shanghai`）
2. 购买 NAT 网关（小型规格），绑定子网
3. 申请 EIP，绑定 NAT 网关
4. 云函数配置「网络访问 → 私有网络」，选择该 VPC/子网
5. 部署一个临时函数请求 `https://ifconfig.me`（或任意回显出口 IP 的服务），确认返回的是该 EIP；验证完成后立即删除该临时函数
6. 公众号后台填入该 EIP，此后不再改动

## 2. 集合与索引

共用设备鉴权集合由 cloudbase 函数管理，统一放在公共设置 `SHARED_COLLECTIONS`（`cb_*`）；
公众号函数只消费这套集合做会话校验，不再持有自己的客户端、会话、配对与 nonce 集合。
公众号专属集合以 `wx_*` 命名。函数访问集合时若尚未创建会先执行创建，无需手工预建；
索引与 TTL 仍按下列口径配置。所有集合权限设为「仅管理端可读写」，禁止客户端 SDK 直连。

### cloudbase 函数管理的集合

| 集合 | 归属 | 索引与 TTL |
|------|------|------------|
| `cb_clients` | 共用 | 主键 `_id` = clientId；组合索引 `group + status` |
| `cb_pairings` | 共用 | 主键 `_id` = sha256(code)；TTL 索引 `expireAt` |
| `cb_sessions` | 共用 | 主键 `_id` = sha256(sessionToken)；TTL `expireAt`；唯一索引 `refreshHash`；组合 `clientId + status` |
| `cb_nonces` | 共用 | 主键；TTL `expireAt` |
| `cb_accounts` | cloudbase 专属 | 主键 `_id` = 别名；唯一索引 `appid` |
| `cb_request_logs` | cloudbase 专属 | 主键；TTL 30 天；组合 `clientId + createdAt`；`eventType` |
| `cb_usage` | cloudbase 专属 | 主键 `_id = current`；仅管理端读写；保存 15 分钟用量快照 |
| `cb_meta` | cloudbase 专属 | 主键 `_id = cloudbase-platform`；平台元数据 |

### 公众号函数专属集合

| 集合 | 索引与 TTL |
|------|------------|
| `cb_wechat_accounts` | 主键 `_id` = 别名；唯一索引 `appid` |
| `cb_wechat_account_profiles` | 主键 `_id` = 别名；只存业务元数据，密钥留在 `cb_wechat_accounts` |
| `cb_wechat_tokens` | 主键 `_id` = appid（`version` 供抢刷新权 CAS） |
| `cb_wechat_idempotency` | 主键；TTL `expireAt`；组合 `status + createdAt` |
| `cb_wechat_quota` | 主键 `clientId:日期:档位`；TTL 35 天 |
| `cb_wechat_ip_guard` | 主键 = sha256(`ip:v1:` + IP)；TTL `expireAt` |
| `cb_wechat_circuits` | 主键 `account:动作范围`；无 TTL |
| `cb_wechat_request_logs` | 主键；TTL 30 天；组合 `clientId + createdAt`；`eventType` |

> 集合名统一由 `packages/runtime/src/shared/collections.ts` 定义，wechat 与 cloudbase 链式代理共用同一份。

> 上线前先手工写入一条 `allow`（自家出口 IP），避免部署期误封。
>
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

按函数裁剪：`wechat` 注入公众号业务所需变量；`health` 只注入它实际读取的主密钥与其轮换值；
`cloudbase` 注入设备鉴权与云开发信息共用的地域、环境 ID、数据库 API Key 与主密钥；
管理 API 临时凭据由宿主经 CLI 登录态现取现传，不写入函数配置。
签名窗口 `CLOUDBASE_SIGNATURE_WINDOW` 不注入，由 `cloudfunctions/health/lib/config.ts` 使用代码默认值。
白名单在各函数 `function.config.ts` 的 `envKeys`，新增函数或读取项必须显式登记，否则构建失败。

## 4. 云函数配置

| 项 | 值 |
|----|-----|
| 名称 | `wechat` |
| 地域 | 华东（上海，`ap-shanghai`）；VPC/NAT/EIP 必须同地域 |
| 运行时 | Node.js 24.11（CJS 加载） |
| 内存 / 超时 | 1024 MB / 60 s |
| 最小实例数 | 建议先设 0，观察一周冷启动频率后再定 |
| 最大实例数 | 平台支持则限为 2——实例内令牌桶与 IP 计数按实例数放大 |

## 5. 运行形态与 HTTP 访问

函数形态由 `function.config.ts` 的 `triggers` 决定：声明 http 触发 → 构建期生成 `server.js` 与 `scf_bootstrap`
（HTTP/Web 函数，可 URL 直连）；否则为 Event 形态（`tcb fn invoke` 或 SDK `callFunction` 调用）。
两种形态共用同一份业务代码，差异只在入口：

| 函数 | 形态 | 入口 | 说明 |
|------|------|------|------|
| `health` | HTTP（Web 函数） | `server.js` + `scf_bootstrap` | 无数据库依赖，经 `https://<env>.service.tcloudbase.com/health` 直连，已实测 `200` |
| `wechat` | HTTP（Web 函数） | `server.js` + `scf_bootstrap` | 经 `https://<env>.service.tcloudbase.com/wechat` 直连，只承载公众号业务端点 |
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

## 6. 网关路由管理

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
| `/wechat` | `wechat`（WEB_SCF） | `$LATEST` | Enable | 启用 |
| `/cloudbase` | `cloudbase`（WEB_SCF） | `$LATEST` | Enable | 启用 |

三个 Web 路由的形态、版本与透传由部署脚本在每次部署后校验并自动校正，不需要手工 `routes edit`。

路由变更后若仍返回旧状态（如已删路由仍报 `GATEWAY_ROUTE_DISABLED`），是默认域名走 CDN
（`AccessType: CDN`）的边缘缓存未过期，等待缓存过期或刷新 CDN 即可，配置层面已生效。
