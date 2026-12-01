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

1. 创建 VPC 与子网（与云函数同地域，固定华南）
2. 购买 NAT 网关（小型规格），绑定子网
3. 申请 EIP，绑定 NAT 网关
4. 云函数配置「网络访问 → 私有网络」，选择该 VPC/子网
5. 部署一个临时函数请求 `https://ifconfig.me`（或任意回显出口 IP 的服务），确认返回的是该 EIP；验证完成后立即删除该临时函数
6. 公众号后台填入该 EIP，此后不再改动

## 2. 集合与索引（12 个）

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
| `zhai_cloudbase_info` | 主键 `_id = current`；仅管理端读写；保存 15 分钟用量快照 |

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

按函数裁剪：`wechat` 注入公众号业务所需变量；`health` 只注入它实际读取的 3 项
（CLOUDBASE_MASTER_KEY、CLOUDBASE_MASTER_KEY_NEXT、CLOUDBASE_SIGNATURE_WINDOW）；
`cloudbase` 注入设备鉴权与云开发信息共用的地域、环境 ID、数据库 API Key、主密钥与签名窗口；
管理 API 临时凭据由宿主经 CLI 登录态现取现传，不写入函数配置。
白名单在 `scripts/build/build-functions.mjs` 的 `functionEnvAllowList`，新增读取项时须同步。

## 4. 云函数配置

| 项 | 值 |
|----|-----|
| 名称 | `wechat` |
| 地域 | 华南（广州），与微信服务器同区域；VPC/NAT/EIP 必须同地域 |
| 运行时 | Node.js 24.11（CJS 加载） |
| 内存 / 超时 | 1024 MB / 60 s |
| 最小实例数 | 建议先设 0，观察一周冷启动频率后再定 |
| 最大实例数 | 平台支持则限为 2——实例内令牌桶与 IP 计数按实例数放大 |

## 5. 运行形态与 HTTP 访问

新增函数按产物是否含 `scf_bootstrap` 判定形态：不含 → Event（`tcb fn invoke` 或 SDK `callFunction` 调用）；
含 → HTTP（Web 函数，需要 URL 直连）。两种形态共用同一份业务代码，差异只在入口：

| 函数 | 形态 | 入口 | 说明 |
|------|------|------|------|
| `health` | HTTP（Web 函数） | `server.js` + `scf_bootstrap` | 无数据库依赖，经 `https://<env>.service.tcloudbase.com/health` 直连，已实测 `200` |
| `wechat` | HTTP（Web 函数） | `server.js` + `scf_bootstrap` | 经 `https://<env>.service.tcloudbase.com/wechat` 直连，只承载公众号业务端点 |
| `cloudbase` | Event（普通云函数） | 仅 `index.js` | 单条 SCF 路由 `/cloudbase`（路径透传）承载 HTTP API：`/cloudbase/device/auth.*` 设备鉴权、`GET /cloudbase/info` 用量查询；`fn invoke cloudbase --params '{"action":"pairingCode.issue"}'` 签发配对码 |

构建时若函数目录存在 `server.ts`，会额外产出 `server.js` 并强制要求 `scf_bootstrap`；
部署脚本按「产物含 `scf_bootstrap` 且函数不存在」判定首次创建，只有首次才传 `--httpFn --path /<函数名>`，
后续更新不带该参数（重复传会因路径已被占用而报错，此时代码其实已更新）。

函数类型在创建时锁定，Event ↔ HTTP 只能删除重建。`wechat` 曾因「Web 形态缺凭据」误判回退为 Event，
接入 API Key 后确认两种形态都不注入临时凭据、问题与形态无关，已删除重建为 HTTP 型。
另外，首次由 `--httpFn` 创建的路由可能被建成 `SCF` 类型，需用 `routes edit` 校正为
`WEB_SCF + $LATEST + enablePathTransmission`（与 `health` 一致），否则存在按事件模式转发的隐患。

`cloudbase` 刻意选择 Event 形态：Web 函数无法用 `fn invoke` 承载配对码签发，而 Event 函数可通过
SCF 路由（开启路径透传）同时服务 HTTP API。部署脚本用 `SCF_ROUTE_BINDINGS` 维护单条 `/cloudbase` 路由；
旧的 `/device-auth`、`/cloudbase-info` 路由不再由脚本接管，需按第 6 节手工删除。
首次上线需删除云端旧的 `device-auth`、`cloudbase-info`、`pairing-code-issuer` 三个函数，
否则它们仍占用配置与日志资源（路由已由部署脚本接管）。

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
| `/cloudbase` | `cloudbase`（SCF） | `$LATEST` | Enable | 启用 |

路由变更后若仍返回旧状态（如已删路由仍报 `GATEWAY_ROUTE_DISABLED`），是默认域名走 CDN
（`AccessType: CDN`）的边缘缓存未过期，等待缓存过期或刷新 CDN 即可，配置层面已生效。
