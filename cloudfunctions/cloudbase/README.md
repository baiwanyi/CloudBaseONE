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

设备鉴权端点：

- `POST /cloudbase/device/auth.pair`：配对码换设备凭据
- `POST /cloudbase/device/auth.session`：签名换会话
- `POST /cloudbase/device/auth.refresh`：刷新令牌换会话
- `POST /cloudbase/device/auth.logout`：撤销会话
- `GET /cloudbase/device/auth.devices`：设备列表
- `DELETE /cloudbase/device/auth.devices/<clientId>`：吊销设备

云开发信息只接受 `GET /cloudbase/info`，需 Bearer 会话与宿主传入的 CLI 临时凭据头。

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
    "data": {
        "code": "A1B2C3D4",
        "expiresAt": 1764585600000
    },
    "error": null,
    "meta": { "attempts": 0, "durationMs": 12 }
}
```

## 平台初始化

新环境首次启用时调用，建齐设备鉴权、账号、请求日志、用量缓存与元数据集合，并写入平台元数据；重复调用幂等。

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
- `CLOUDBASE_CLIENT_IP_FIELD`：网关注入的来源 IP 字段，可选。未配置时按 `requestContext` 的 `sourceIp` / `sourceIP` / `clientIp` / `remoteAddress` / `remoteAddr` 依次探测；解析不到会在云日志输出一次 `[ip-guard] 来源 IP 缺失，requestContext 键=…`（只含键名），据此把实际字段名填入本项即可

管理 API 临时凭据由宿主经请求头传入，不写入函数配置。

## 安全边界

- 设备鉴权与云开发信息按来源 IP 限流，会话令牌与刷新令牌只以摘要落库。
- 来源 IP 缺失时（网关不下发或字段名未配置）不写入锁定表、只做宽松限频，避免单个攻击者把全局来源锁死。
- 配对码由服务端 API Key 保护（常量时间比较、经 HTTPS 传输），一次性使用且只以 sha256 摘要落库。
- 所有响应经统一包络与 6 项安全响应头输出，不回显密钥、环境 ID、请求头、堆栈或客户端 IP 明文。
