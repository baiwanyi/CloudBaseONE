# wechat 云函数

微信公众号中转服务：多账号凭证管理、服务端 API 代理、消息与事件回调、关键字被动回复。单一 Web 函数挂载 `/wechat`，由部署命令创建并透传子路径。

## 形态与配置

| 项 | 值 |
|---|---|
| 形态 | HTTP（Web 函数），网关路由 `/wechat`，`enablePathTransmission: true` |
| 触发 | `function.config.ts` 的 `{ type: 'http', path: '/wechat' }` |
| 运行时 | Node.js 24.11，1024 MB / 60 s |
| 数据库 | CloudBase NoSQL，集合前缀 `wx_` |

必填环境变量：`CLOUDBASE_ENV_ID`、`CLOUDBASE_REGION`、`CLOUDBASE_APIKEY`、`WECHAT_MASTER_KEY`、`WECHAT_ADMIN_KEY`。
可选环境变量：`WECHAT_MASTER_KEY_NEXT`、`WECHAT_ADMIN_KEY_NEXT`、`WECHAT_TOKEN_MODE`、`WECHAT_REQUEST_TIMEOUT_MS`、`WECHAT_API_BASE`、`WECHAT_ALLOWED_CIDRS`、`WECHAT_CALLBACK_ALLOWED_CIDRS`。

`WECHAT_MASTER_KEY` 为 32 字节 base64，用于加密 AppSecret、EncodingAESKey 与接口调用凭据；`WECHAT_ADMIN_KEY` 为管理面 Bearer 密钥，长度不低于 32 位。

## 三类流量

| 流量 | 路径 | 鉴权 | 响应 |
|---|---|---|---|
| 管理面 | `/wechat/admin/**` | `Authorization: Bearer <WECHAT_ADMIN_KEY>` | 六字段 JSON 包络 |
| 代理面 | `/wechat/api/{account}/**` | 同上 | JSON 包络；二进制能力返回原始内容 |
| 微信回调 | `/wechat/callback/{account}` | 微信 `signature` / `msg_signature` | 纯文本 `echostr` 或 XML |
| 设备会话代理 | `/wechat/proxy/**` | cloudbase 签发的会话 Bearer | 六字段 JSON 包络 |

`{account}` 可填账号别名或 AppID；别名在账号新增时指定。

## 管理面

| 方法 | 路径 | 说明 |
|---|---|---|
| GET / POST | `/admin/accounts` | 账号列表 / 新增或整字段更新 |
| GET / PATCH / DELETE | `/admin/accounts/{account}` | 详情 / 局部更新 / 删除 |
| POST | `/admin/accounts/{account}/verify` | 校验凭据并写入 `verifiedAt` |
| POST | `/admin/accounts/reencrypt` | 主密钥轮换后的批量重加密 |
| GET / POST | `/admin/tokens/{account}` | 令牌元信息 / 强制刷新 |
| GET / POST | `/admin/replies` | 规则列表 / 新增 |
| PATCH / DELETE | `/admin/replies/{id}` | 启停或改优先级 / 删除 |
| GET | `/admin/events` | 回调事件分页 |
| GET | `/admin/audit` | 调用审计分页 |
| GET | `/health` | 配置就绪与账号数量 |

账号新增示例：

```bash
curl -X POST https://<env>.service.tcloudbase.com/wechat/admin/accounts \
  -H "Authorization: Bearer $WECHAT_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"alias":"main","appid":"wx1234567890abcdef","appSecret":"…","token":"…","encodingAesKey":"…","msgMode":"safe"}'
```

响应只返回掩码字段（`appSecretMask`、`hasToken`、`hasAesKey`），不回显任何密钥明文。

## 代理面

通用入口：

```bash
curl -X POST https://<env>.service.tcloudbase.com/wechat/api/main/call \
  -H "Authorization: Bearer $WECHAT_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"capability":"menu.get"}'
```

`capability` 必须来自 `packages/wechat-mp/src/capabilities.ts` 的白名单；参数禁止携带 URL 与 `access_token`，令牌由服务端注入。上传能力（素材）需改用语义化端点：

| 分组 | 端点 |
|---|---|
| 自定义菜单 | `POST/GET/DELETE /api/{account}/menu`、`/menu/conditional`、`/menu/match`、`/menu/current` |
| 基础消息 | `/api/{account}/messages/custom`、`/typing`、`/mass`、`/mass/preview`、`/mass/{msgId}`、`/template`、`/templates`、`/custom/records` |
| 素材管理 | `/api/{account}/media/temp`、`/media/permanent`、`/media/news`、`/media/count`、`/media/uploadimg` |
| 留言管理 | `/api/{account}/comments`、`/comments/open`、`/close`、`/mark`、`/unmark`、`/comments/reply` |
| 发布能力 | `/api/{account}/drafts`、`/drafts/{mediaId}`、`/drafts/count`、`/publish`、`/publish/{publishId}`、`/publish/articles/{articleId}` |
| 用户管理 | `/api/{account}/users`、`/users/{openid}`、`/users/batch`、`/users/{openid}/remark`、`/tags`、`/tags/{tagId}/users`、`/blacklist` |
| 数据统计 | `/api/{account}/datacube/users`、`/articles`、`/read`、`/share`、`/messages`、`/interfaces`（含 `hour`/`week`/`month`/`dist` 变体） |
| 其它 | `/api/{account}/qrcode`、`/qrcode/{ticket}`、`/shorturl`、`/ticket/jsapi`、`/callback-ip`、`/quota/clear`、`/autoreply`、`/token/refresh` |

素材上传使用 JSON + base64（≤ 6 MiB 原始字节）：

```json
{ "type": "image", "fileBase64": "…", "filename": "a.png", "contentType": "image/png" }
```

获取素材与二维码图片默认返回元信息，带 `?raw=1` 返回二进制。

## 设备会话代理面

公众号端三类请求统一落到 wechat 函数，Bearer 令牌由 cloudbase 函数签发与刷新，会话档案与设备档案共用 `cb_sessions` / `cb_clients`：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/wechat/proxy/accounts/credentials` | 保存 AppID/AppSecret，加密落库后换取 access_token，只回掩码 |
| POST | `/wechat/proxy/accounts/sync` | 回写账号展示信息、类型、认证与动作范围 |
| POST | `/wechat/proxy/invoke` | 平台动作名映射为能力白名单后调用微信 API |

动作名映射只接受登记项，未知动作返回 `ACTION_UNKNOWN`；`file` 与二进制上传走各能力的语义化端点，不经通用调用入口。

## 微信回调

公众平台「服务器配置」：

- URL：`https://<env>.service.tcloudbase.com/wechat/callback/main`
- Token / EncodingAESKey：与账号记录一致
- 消息加解密方式：安全模式（推荐）/ 兼容 / 明文，与账号 `msgMode` 一致

处理流程：验签（5 分钟时间窗）→ 安全模式解密并校验 AppID → 按 MsgId 幂等落库 → 关键字规则匹配 → 被动回复（安全模式加密）。重复推送直接返回 `success`；未命中规则同样返回 `success`。

关键字规则支持 `exact` / `prefix` / `contains` 三种匹配，不支持正则；文本回复上限 2048 字节，图文 1–10 条。

## 存储集合

| 集合 | 主键 | 说明 |
|---|---|---|
| `wx_accounts` | 账号别名 | 账号档案与加密凭据 |
| `wx_tokens` | `{appid}_{kind}` | 令牌密文、到期时间、锁与失败计数 |
| `wx_replies` | `{alias}_reply_{随机}` | 关键字规则 |
| `wx_events` | `msg_{MsgId}` 或派生摘要 | 回调事件，30 天保留 |
| `wx_audit_logs` | `requestId` | 调用审计，30 天保留 |
| `wx_users` | `{appid}_{openid}` | 用户最近互动 |
| `wx_meta` | `wechat-platform` | 平台元数据 |

集合在首次访问时自动创建；`expireAt` 由后续治理任务按条件删除清理。

## 安全与限制

- 管理密钥常量时间比较，支持双槽轮换；来源白名单可选，配置后来源缺失即拒绝。
- 管理面 20 qps / 突发 40，回调面按来源 IP 10 qps / 突发 20。
- 能力路径只能来自白名单，接口域名只允许官方地址或本地回环。
- XML 解析拒绝 DOCTYPE 与实体声明，限制总长 64 KiB、节点 200、嵌套 5 层。
- 令牌刷新走数据库 CAS 锁；失效时最多强制刷新并重放一次；刷新失败优先降级旧凭据。
- 回调响应必须在 5 秒内返回，链路内不做素材下载与第三方调用。
- 群发、模板消息、评论等接口依赖公众号类型与认证状态，未开通返回 `48001`。
