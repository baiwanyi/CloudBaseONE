# cloudbase 云函数

统一云函数：以单一函数承载设备鉴权、配对码签发、平台初始化与云开发信息四类能力，各功能使用独立 API 入口。

## API 接口

统一网关别名 `/cloudbase`（单条 WEB_SCF 路由，路径透传），函数内按子路径区分能力：

| 能力 | 入口 | 调用方式 |
|------|------|----------|
| 设备鉴权 | `/cloudbase/device/auth.*` | HTTP（网关 `WEB_SCF` 上游，路径透传） |
| 云开发信息 | `/cloudbase/info` | HTTP（同上） |
| 配对码签发 | `POST /cloudbase` body `action=pairingCode.issue` | HTTP（服务端 API Key 凭据） |
| 平台初始化 | `POST /cloudbase` body `action=platform.init` | HTTP（服务端 API Key 凭据） |
| 来源准入管理 | `POST /cloudbase` body `action=accessRule.*` / `accessControl.config` | HTTP（服务端 API Key 凭据） |

设备鉴权端点：

- `POST /cloudbase/device/auth.pair`：配对码换设备凭据
- `POST /cloudbase/device/auth.session`：签名换会话
- `POST /cloudbase/device/auth.refresh`：刷新令牌换会话
- `POST /cloudbase/device/auth.logout`：撤销会话
- `GET /cloudbase/device/auth.devices`：设备列表
- `DELETE /cloudbase/device/auth.devices/<clientId>`：吊销设备

云开发信息只接受 `GET /cloudbase/info`，需 Bearer 会话与宿主传入的 CLI 临时凭据头。

## 源码结构

| 目录 | 职责 |
|------|------|
| `index.ts` | 入口组装：`defineFunction` + 全局管道 + 路由表 + 错误归一 + 审计日志 |
| `middleware/` | runtime 中间件实现：`context` 作用域、`pipeline` 来源 IP 与计时、`guards` 路由级守卫 |
| `routes/` | 路由声明与处理器：`auth` 设备端点、`info` 云开发信息、`pairing` / `init` / `access-control` 管理端点 |
| `routes/handlers/` | 设备端点业务编排：配对、会话、设备管理，只读取守卫回填的鉴权结果 |
| `lib/` | 基础设施：配置、数据库句柄、设备鉴权装配、限流/配额/准入/熔断适配器、包络与文案 |

全局管道只执行 `resolveScopeClientIp`；耗时由作用域的单调时钟计算，写入响应 `meta.durationMs` 与请求日志。
路由级守卫按 `来源准入 → 方法白名单 → 鉴权` 声明，两者职责不交叉。所有响应经统一包络与 7 项安全响应头输出。

## 配对码签发

```bash
curl -X POST https://<envId>.service.tcloudbase.com/cloudbase \
  -H 'Content-Type: application/json' \
  -d '{"action":"pairingCode.issue","credential":"<服务端 API Key>"}'
```

成功返回六字段包络，`data` 中含：

```json
{
    "ok": true,
    "requestId": "xxxxxxxx",
    "action": "pairingCode.issue",
    "data": { "code": "A1B2C3D4", "expiresAt": 1764585600000 },
    "error": null,
    "meta": { "attempts": 0, "durationMs": 12 }
}
```

## 平台初始化

新环境首次启用时调用，建齐设备鉴权、账号、请求日志、用量缓存、日配额、限流窗口、失败锁定、熔断与元数据集合，写入平台元数据，并按 `expireAt` 回收过期治理文档；重复调用幂等。

```bash
curl -X POST https://<envId>.service.tcloudbase.com/cloudbase \
  -H 'Content-Type: application/json' \
  -d '{"action":"platform.init","credential":"<服务端 API Key>"}'
```

## 配置

- `CLOUDBASE_ENV_ID`：环境 ID，必填
- `CLOUDBASE_APIKEY`：服务端 API Key，数据库访问凭证
- `CLOUDBASE_MASTER_KEY`：主密钥，必填
- `CLOUDBASE_MASTER_KEY_NEXT`：轮换期旧主密钥，可选
- `CLOUDBASE_REGION`：地域，可选（SCF 保留 `TENCENTCLOUD_*` 前缀，故不用该名）
- `CLOUDBASE_SIGNATURE_WINDOW`：签名时间窗，默认 300 秒
- `CLOUDBASE_CLIENT_IP_FIELD`：强制指定来源 IP 字段，可选。未配置时先按 `requestContext` 候选字段探测，再按值兜底识别。**2026-12-04 实测：本环境网关不下发来源 IP**——配对准入改为按「配对码 sha256 摘要」维度计数（单码 5 次/10 分钟且不写锁定表），诊断清单落到 `cb_meta/ip-diagnostic`；签名失败仍由设备维度的 `clientId` 锁定兜底

管理 API 临时凭据由宿主经请求头传入，不写入函数配置。

## 安全边界

- 设备级 QPS 与配对准入全部落库（`cb_rate_limits`）：本地令牌桶做零 IO 预检，跨实例固定窗口做硬上限；网关不下发来源 IP 时配对改为按配对码摘要计数且不写锁定表。会话令牌与刷新令牌只以摘要落库。
- 来源准入对高权限凭据端点同样生效：白名单模式下来源 IP 解析失败按 fail-closed 拒绝，黑名单模式仍 fail-open；配置规则时须先加规则再启用，避免管理端点被自身策略锁死。
- 签名失败锁定落库（`cb_lockouts`）且不依赖来源 IP：按 `clientId + IP` 双维度计数，IP 缺失时退化为按设备维度，不会跨设备共享；10 分钟窗口内 5 次失败即锁定 15 分钟，跨实例一致，存储读失败 fail-open。
- 设备级日配额按 UTC 日窗口在 `cb_quotas` 计数，用条件自增把「判限 + 扣减」收进一条语句，并发下不会超发。档位映射：`device.auth/devices` 与 `cloudbase/info` 归 `read`，`session` / `refresh` / `logout` / `device/revoke` 归 `write`，未登记动作按 `write` 计；`upload` / `publish` 为保留档位。
- 配额按调用次数计费（失败重试同样计入）。设备档案缺失 `dailyQuota` 时按标准额度补齐（read 5000 / write 300 / upload 100 / publish 5），显式写 0 才表示该档位禁止。
- 云开发信息上游由熔断器保护，状态落 `cb_circuits`：网络类错误连续 3 次失败熔断 30 秒，限频类熔断 60 秒，权限类与业务类不熔断；熔断打开期间直接返回 `isLive=false` 降级快照。
- 治理文档（`cb_nonces` / `cb_quotas` / `cb_rate_limits` / `cb_lockouts`）都带 `expireAt`，`platform.init` 时按条件删除回收，不依赖平台 TTL 索引。
- 配对码由服务端 API Key 保护（常量时间比较、经 HTTPS 传输），一次性使用且只以 sha256 摘要落库。
- 所有响应经统一包络与运行时的 7 项默认安全响应头输出，不回显密钥、环境 ID、请求头、堆栈或客户端 IP 明文。
- `Strict-Transport-Security` 直接沿用运行时默认基线（`max-age=31536000; includeSubDomains`），入口不再重复注入弱化值。
