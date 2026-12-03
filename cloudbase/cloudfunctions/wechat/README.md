# wechat 云函数

公众号 API 中转业务函数：对外 **5 个端点契约**（6 个 method-path 组合），**57 个动作**统一经 `/v1/invoke` 单入口复用。设备鉴权由统一 `cloudbase` 云函数承载，共享域位于 `packages/runtime/src/middleware/device`；本函数不提供配对、会话等设备端点。

部署说明见 [`../../README.md`](../../README.md)，HTTP 安全设计见 [`../../docs/middleware-security.md`](../../docs/middleware-security.md)。

## 对外端点

统一挂载在 `https://<env>.service.tcloudbase.com/wechat` 下：

| 方法 | 路径 | 鉴权 | 用途 |
|------|------|------|------|
| POST | `/wechat/v1/accounts/sync` | 会话 | 上报账号资料并回写授权动作范围；不接收也不返回密钥 |
| GET | `/wechat/v1/actions` | 会话 | 返回 57 个动作的自省清单 |
| GET | `/wechat/v1/security/ips` | owner | 分页读取 IP 白名单与黑名单 |
| POST | `/wechat/v1/security/ips` | owner | 新增名单项，可带原因与封禁时长 |
| DELETE | `/wechat/v1/security/ips/{ip}` | owner | 移除指定名单项 |
| POST | `/wechat/v1/invoke` | 会话 | 业务动作唯一入口 |

契约在 `api.ts` 的 `API_CONTRACTS` 声明：`path` / `match` / `methods` 参与运行时路由匹配，其余字段用于自省与文档。

## 业务动作

`lib/actionRegistry.ts` 登记 57 个动作，表内即白名单，未知动作不会回退为任意路径代理：

| 分类 | 数量 |
|------|------:|
| `base.*` 诊断 | 3 |
| 菜单 | 3 |
| 用户 | 3 |
| 标签 | 9 |
| 数据统计 | 21 |
| 素材 | 3 |
| 草稿与发布 | 5 |
| 留言 | 8 |
| 二维码 | 2 |
| **合计** | **57** |

`/v1/invoke` 编排链路：

1. 解析 JSON 并校验入参；`X-Wx-Action` 仅作日志标记，路由与授权以 body 的 `action` 为准。
2. 精确查表校验动作，未知动作返回 `ACTION_UNKNOWN`。
3. Bearer 会话鉴权；失败触发 IP 阶段二封禁。
4. 存储降级检查：拒绝非幂等写与全部写动作。
5. 归一幂等键，执行实例令牌桶。
6. 非降级状态下检查熔断、扣减日配额。
7. 读取账号并要求 `active`（账号别名即 AppID）。
8. 幂等占位：`done` 回放，`failed/pending` 冲突。
9. `forwardRequest` 转发上游：Token 注入、重试、上传魔数校验、multipart、二进制响应。
10. 成功回写熔断与幂等；失败释放稀缺档配额并记录熔断。

## 目录

| 文件 | 职责 |
|------|------|
| `index.ts` | 事件入口：作用域、守卫链、分发、错误归一、请求日志 |
| `api.ts` | 5 个端点契约与运行时路径匹配 |
| `types.ts` | 纯类型声明：包络（复用 `packages/runtime/src/shared`）、集合记录、请求/响应、规则 |
| `lib/actionRegistry.ts` | 57 个动作白名单、规则默认值、动作自省与严格上游 URL 拼接 |
| `lib/config.ts` | **唯一**读取 `process.env` 的模块，首次调用惰性解析并冻结缓存 |
| `lib/repository.ts` | `CloudBaseApp` + `DatabaseService` 读写、`updateWhere` CAS、只读缓存与 stale 降级 |
| `lib/deviceAuth.ts` | 会话校验适配；配对与会话生命周期由 `packages/runtime/src/middleware/device` 提供 |
| `lib/accessToken.ts` | Token 内存缓存、singleflight、CAS 抢刷新权、standard/stable 模式 |
| `lib/admission.ts` | 实例令牌桶、四档日配额、幂等键规范与三状态占位 |
| `lib/ipPolicy.ts` | 两阶段 IP 守卫、网关来源字段解析、摘要化名单与阶梯封禁 |
| `lib/circuit.ts` | 账号级与动作级熔断，到期 CAS 抢占单个探测权 |
| `lib/forward.ts` | 上游请求构造、Token 注入、重试状态机、上传校验与二进制响应 |
| `lib/logger.ts` | 请求日志批量刷出、审计与告警写库、保留期与脱敏 |
| `lib/errors.ts` | `ProxyError`、错误码/HTTP 状态、微信错误码分类与送达三态 |
| `lib/messageTexts.ts` | 错误码默认文案与全部模块中文提示模板 |
| `lib/upstreamErrorCodes.ts` | 微信全局错误码中英对照表（约 1962 条，加载时建 Map 供 O(1) 查询） |
| `lib/endpoints.ts` | 对外路径前缀与 5 个端点常量，另含 2 个微信 Token 上游路径 |
| `lib/constants.ts` | 集合名、默认值、TTL、阈值、正则与 MIME/魔数等静态常量 |
| `lib/crypto.ts` | 从 `packages/runtime/src/middleware/device` 转出摘要、HMAC、签名规范等能力，不自行实现加密 |

## 入口编排

- **守卫**：请求体体积（`CLOUDBASE_MAX_BODY_BYTES`）→ IP 阶段一（仅未认证请求）。
- **分发**：`accounts/sync` → `actions` → `security/ips` → `security/ips/{ip}` → `invoke` → `NOT_FOUND`。
- **IP 阶段二**：只在鉴权/授权失败后执行；已认证请求不受封禁名单影响。
- **错误归一**：`ProxyError` 原样；`DeviceAuthError` 转译；配置/密钥格式错误 → `CONFIG_MISSING`；存储不可用 → `INTERNAL_ERROR`；`HttpInputError` 按 405 / 413 / 400 映射；其余 500。
- **日志**：`onCompleted` 以 detached side effect 写请求日志并触发批量刷出。
- **出口**：`okEnvelope` / `failEnvelope` 构造六字段包络，`renderResponse` 统一序列化并补齐 6 项安全响应头与 CORS。

## 形态与部署

- 部署为 **HTTP（Web 函数）**：`function.config.ts` 声明 http 触发，构建期生成 `server.js`（复用 `index.ts` 的 `main`）与 `scf_bootstrap`（固定监听 `0.0.0.0:9000`）。
- 网关路由 `/wechat` 须为 `WEB_SCF + $LATEST + 路径透传`；函数类型创建后锁定，Event ↔ HTTP 只能删除重建。本函数的 `main` 由 `createHttpFunction` 构造，只接受 HTTP 事件，`tcb fn invoke` 传 plain object 不匹配端点契约，因此不可用于业务调用（仅供本地与单测直接调用）。`cloudbase` 函数不同：其入口专门从根路径 POST body 读取 `action=pairingCode.issue`，故配对码签发仍可经 `fn invoke` 完成。
- 数据库经 `cloudbase/sdk` 访问，凭据由 `lib/config.ts` 注入；平台不向函数注入临时凭据，运维模式（`CLOUDBASE_OPS_MODE=1`）改用临时密钥 + sessionToken。

## 配置

`getConfig()` 在首次调用时惰性解析、冻结并缓存，并非进程启动即校验。配置缺失或非法归一为 `CONFIG_MISSING`，不默认值兜底的部分以注释标明。

| 变量 | 默认 | 说明 |
|------|------|------|
| `CLOUDBASE_MASTER_KEY` | 无 | 必填，32 字节 base64，加解密所有敏感字段 |
| `CLOUDBASE_ENV_ID` | `null` | 运维模式必填；仓库层数据库访问时强制要求 |
| `CLOUDBASE_APIKEY` | `null` | 服务端 API Key；缺失不触发启动错误，但实际数据库调用会失败 |
| `CLOUDBASE_REGION` | `null` | 长驻进程无法从事件推断地域，需显式注入（SCF 保留 `TENCENTCLOUD_*` 前缀，故不用该名） |
| `CLOUDBASE_MASTER_KEY_NEXT` | `null` | 轮换期旧密钥，解密先新后旧 |
| `CLOUDBASE_SIGNATURE_WINDOW` | `300` | 签名时间窗（秒） |
| `CLOUDBASE_CLIENT_IP_FIELD` | `null` | 网关注入来源 IP 的字段名 |
| `CLOUDBASE_CORS_ORIGINS` | `[]` | 精确来源白名单，禁止 `*` |
| `CLOUDBASE_TIMEOUT_MS` | `8000` | 上游请求超时 |
| `WECHAT_UPLOAD_TIMEOUT_MS` | `45000` | 上传请求超时 |
| `CLOUDBASE_MAX_BODY_BYTES` | `5767168` | 请求体上限 |
| `WECHAT_MAX_MEDIA_BYTES` | `4194304` | 素材大小上限 |
| `CLOUDBASE_REFRESH_LOCK_TIMEOUT_MS` | `15000` | Token 刷新锁超时 |
| `WECHAT_TOKEN_MODE` | `standard` | `standard` / `stable` |
| `WECHAT_TOKEN_EARLY_REFRESH_SECONDS` | `300` | Token 提前刷新窗口 |
| `CLOUDBASE_MAX_ATTEMPTS` | `3` | 上游失败重试次数 |
| `WECHAT_API_ORIGIN` | `https://api.weixin.qq.com` | 上游基址，可指向本地 mock |
| `CLOUDBASE_LOG_RETENTION_DAYS` | `30` | 日志保留天数 |
| `CLOUDBASE_OPS_MODE` | `false` | 仅运维脚本置 1，云函数不注入 |
| `TENCENTCLOUD_SECRETID` | `null` | 仅运维模式读取 |
| `TENCENTCLOUD_SECRETKEY` | `null` | 仅运维模式读取 |
| `TENCENTCLOUD_SESSIONTOKEN` | `null` | 仅运维模式读取，可选 |

`.env.example` 只列必须注入云函数的参数；其余可选参数使用代码默认值，需要覆盖时单独配置云端环境变量。

## 安全边界

- 账号别名即 AppID，中转请求不接收、不返回任何密钥字段。
- 会话令牌与刷新令牌只以摘要落库，客户端凭据只用 AES-256-GCM 密文。
- 57 个动作精确白名单 + query 白名单拼装上游 URL，不拼接用户提供的任意路径。
- IP 名单按摘要存储，两阶段守卫分别覆盖未认证与鉴权失败场景。
- 错误文案全中文且不回显堆栈、密钥、环境变量取值；日志文本经控制字符剔除与截断。
