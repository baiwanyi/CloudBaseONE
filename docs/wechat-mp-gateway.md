# 微信公众号云函数中转服务（`cloudfunctions/wechat`）技术方案

> 文档状态：已实施（2026-12-04）。实现与本文的差异见文末「实施记录」。
> 本文依据仓库现有运行时、构建与门禁约束设计，接口路径以微信公众平台官方文档为准；`packages/wechat-mp/src/capabilities.ts` 是接口路径的唯一维护点。
> 历史说明：仓库曾存在 `cloudfunctions/wechat` 并已整体移除，本文是重新建设方案，不假设任何存量集合或代码可复用。

## 0. 结论与关键决策

| 决策点 | 选择 | 理由 |
|---|---|---|
| 函数形态 | 单个 Web 函数 `wechat`，挂 `/wechat`，`enablePathTransmission: true` | 三类流量（管理面、代理面、微信回调）共享账号与 token 缓存；单函数冷启动成本最低 |
| 编排方式 | `defineFunction` + 路由级守卫 + 管道 | 与 `cloudfunctions/health`、`cloudfunctions/cloudbase` 同构，符合仓库既有约定 |
| 响应出口 | JSON 六字段包络 + 原始响应（XML/纯文本/二进制）双出口 | 微信回调和图片下载不能走 JSON 序列化；现有 `renderResponse` 固定 `JSON.stringify`（`packages/runtime/src/middleware/http/response.ts` 101–130） |
| 微信域能力位置 | 新建 `packages/wechat-mp/src/` | 与 `packages/device-auth` 同层；满足「函数间不得相互引用，共享能力上收」 |
| 第三方依赖 | 零新增依赖 | runtime 走零依赖；XML/加解密手写受限实现，`fetch` + `FormData` 用 Node 24 内置 |
| 代理安全 | 能力白名单映射，不接受用户传 URL | 杜绝开放代理与 SSRF（见 §8） |
| 凭证存储 | AppSecret / EncodingAESKey / access_token 全部 AES-256-GCM 加密落库 | 主密钥来自 env，符合「敏感字段加密存储」 |
| token 刷新 | 稳定版 `stable_token` 为默认，DB CAS 抢锁 + 本地 5s 二级缓存 + stale 降级 | 多实例并发下不击穿微信配额 |

## 1. 现有约束（必须遵守，均来自代码与门禁）

1. **函数五件套**：`index.ts` / `function.config.ts` / `package.json` / `tsconfig.json` / `README.md`，缺一即 `check:standards` 失败（`scripts/gate/check-standards.mjs` 28、70–101）。
2. **`process.env` 只能在 `lib/config.ts` 读取**（同上 103–122）。
3. **入口不得手写六字段包络**，必须用 `okEnvelope` / `failEnvelope` / `internalEnvelope`（同上 124–141）。
4. **runtime 纯净**：`packages/runtime/src` 内禁止出现 `wx_`、`cb_wechat_`、`CLOUDBASE_`、`cloudbase.`（同上 162–183，含注释）。因此微信业务符号一律不下沉 runtime；业务函数集合名可使用 `wx_*`，历史约定曾用 `cb_wechat_*`，落地前确认命名空间即可。
5. **`envKeys` 显式声明**，缺失即构建失败（`scripts/build/lib/function-config.mjs` 140–144）；同时 `.env` 必须补齐对应键，否则 `unresolvedKeys` 中止构建（`scripts/build/build-functions.mjs` 165–179）。
6. **文档 ID 不能含冒号**（`docs/deployment.md` 42 行既有实践），token 文档主键用下划线拼接。
7. **数据库访问**：`CloudBaseApp.getInstance({ env, accessKey })` + `new DatabaseService(app)`，单例复用，写操作检查 `updated` / `deleted`（`cloudfunctions/cloudbase/lib/store.ts` 49–62、262–289）。
8. **契约文件**：新增函数后必须 `pnpm run cbf types` 重生成 `types/endpoints.json`，否则「契约一致」门禁失败。

## 2. 整体架构

```
                        ┌──────────────────────────────┐
本地 CLI / 第三方服务 ──▶│  /wechat/admin/*  管理面      │  Bearer AdminKey
                        │  /wechat/api/*    代理面      │  Bearer AdminKey
                        └──────────────┬───────────────┘
                                       │
微信服务器 ─────────────────────────▶ /wechat/callback/{alias}
   GET  验证 echostr                     │  微信签名（sha1）
   POST XML / 安全模式密文               │  可选 IP 段白名单
                                       ▼
┌──────────────────────────────────────────────────────────────┐
│ cloudfunctions/wechat/index.ts                               │
│  withWechatPath(补 /wechat 前缀)                              │
│  defineFunction<WechatScope, WechatPayload>                   │
│   守卫链 → 管道(报文解析/账号解析) → 路由 → handler            │
│   出口 render 钩子：JSON 包络 | raw(XML/text/binary)          │
└───────────┬─────────────────────────┬────────────────────────┘
            │ lib/*                   │ packages/wechat-mp/src/*
            ▼                         ▼
   ┌──────────────────┐      ┌──────────────────────────┐
   │ store（NoSQL）    │      │ capabilities（白名单）    │
   │ secret-box       │      │ client（fetch/超时）      │
   │ token.service    │      │ protocol/xml             │
   │ account.service  │      │ protocol/msg-crypt       │
   │ callback.service │      │ protocol/reply           │
   │ reply.service    │      │ rules                    │
   │ audit.service    │      │ token（纯逻辑判定）       │
   └────────┬─────────┘      └────────────┬─────────────┘
            ▼                             ▼
    CloudBase NoSQL              https://api.weixin.qq.com
```

### 三类请求链路

| 链路 | 入口 | 鉴权 | 出口 |
|---|---|---|---|
| 管理面 | `/wechat/admin/**` | `Authorization: Bearer <AdminKey>` + 限流 | JSON 六字段包络 |
| 代理面 | `/wechat/api/{account}/**` | 同上 + 账号解析 + 能力白名单 | JSON 包络（二进制能力返回 raw） |
| 微信回调 | `/wechat/callback/{account}` | 微信 signature / msg_signature | `text/plain`（echostr）或 XML |

### 双出口（对 runtime 的最小扩展）

现状：`createHttpFunction` 最终固定调用 `renderResponse`，body 必为 JSON 字符串（`packages/runtime/src/middleware/app-factory.ts` 246–251）。微信要求 GET 原样返回 `echostr`、POST 返回 XML、图片返回二进制。因此增加两个通用能力（不含任何业务符号，符合门禁规则 4b）：

1. `packages/runtime/src/middleware/http/response.ts` 新增：

```ts
export function renderRawResponse(
    status: number,
    body: string,
    contentType: string,
    extraHeaders?: Readonly<Record<string, string>>,
    baseHeaders?: Readonly<Record<string, string>>,
    isBase64Encoded?: boolean,
): HttpResponse
```
实现要点：从 base 头里剔除 `Content-Type`，合并 extra（仍禁止覆盖其它安全基线），再显式写入经 `isValidHeaderValue` 校验的 `contentType`。

2. `app-factory.ts` 的 `HttpFunctionOptions` 新增可选钩子（默认行为完全不变）：

```ts
readonly render?: (input: {
    readonly result: DispatchResult<TPayload>
    readonly scope: TScope
    readonly extraHeaders: Readonly<Record<string, string>>
    readonly securityHeaders: Readonly<Record<string, string>>
}) => HttpResponse
```

`wechat` 的 render 钩子：

```ts
const render = ({ result, extraHeaders, securityHeaders }) =>
    isRawPayload(result.payload)
        ? renderRawResponse(result.payload.status, result.payload.body, result.payload.contentType,
              { ...extraHeaders, ...result.payload.headers }, securityHeaders, result.payload.isBase64Encoded)
        : renderResponse(result.status, result.payload, extraHeaders, securityHeaders)
```

同步更新 `packages/runtime/README.md` 第三节 API 表，并在 `__tests__/unit` 补三个用例：Content-Type 覆盖、base64 二进制、安全头不被削弱。

## 3. 目录与模块划分

### 3.1 新增微信域包 `packages/wechat-mp/`

```
packages/wechat-mp/
├── README.md
└── src/
    ├── index.ts             # 汇总出口
    ├── capabilities.ts      # 能力白名单：capability -> { method, path, body, raw }
    ├── client.ts            # callWechatApi：fetch + 超时 + 非 2xx/errcode 归一
    ├── errors.ts            # WechatApiError（errcode / retryable / kind）
    ├── types.ts             # Account、TokenRecord、InboundMessage、ReplySpec 等契约
    ├── token.ts             # 纯逻辑：过期判定、退避计算、token 失效错误码集合
    ├── rules.ts             # 关键字规则匹配（exact / prefix / contains，无正则）
    └── protocol/
        ├── xml.ts           # 受限 XML 解析与生成（拒绝 DOCTYPE/ENTITY，限深度/节点数/文本长度）
        ├── msg-crypt.ts     # 微信签名、AES-128-CBC 加解密、PKCS#7
        └── reply.ts         # 被动回复 XML 构造（text/image/voice/video/music/news）
```

边界：不读 `process.env`、不访问数据库、不 import `cloudfunctions/**`。DB 与配置由函数注入。

### 3.2 新增函数 `cloudfunctions/wechat/`

```
cloudfunctions/wechat/
├── index.ts                 # 入口：路径补全 + 路由汇总 + 双出口 + 完成日志
├── function.config.ts       # name=wechat，http 触发 /wechat，envKeys
├── package.json             # name=wechat, main=index.ts
├── tsconfig.json            # extends ../../../tsconfig.json, rootDir ../../..
├── README.md                # 接口、配置、限制
├── middleware/
│   ├── index.ts
│   ├── context.ts           # WechatScope 定义与工厂
│   ├── guards.ts            # adminKeyGuard / accountGuard / rateLimitGuard / callbackGuard
│   └── render.ts            # JSON / raw 双出口判定
├── lib/
│   ├── config.ts            # 唯一读 env 的文件
│   ├── constants.ts         # 集合名、错误码、路径常量、周期
│   ├── messages.ts          # 中文文案集中管理
│   ├── response.ts          # okResult / failResult / rawResult / normalizeRouteError
│   ├── route-path.ts        # 网关前缀补回
│   ├── store.ts             # 集合访问（自动建集合、判重、CAS 原语）
│   ├── secret-box.ts        # AES-256-GCM 字段加解密 + 主密钥双槽轮换
│   ├── account.service.ts   # 账号 CRUD、唯一性、掩码
│   ├── token.service.ts     # access_token / jsapi_ticket 缓存与刷新
│   ├── gateway.ts           # 代理编排：账号→token→能力→重试→审计
│   ├── callback.service.ts  # 验证、解密、幂等、回复、落库
│   ├── reply.service.ts     # 关键字规则匹配与回复渲染
│   └── audit.service.ts     # 审计与事件落库
└── routes/
    ├── index.ts             # 路由汇总
    ├── health.ts
    ├── admin-accounts.ts
    ├── admin-tokens.ts
    ├── admin-replies.ts
    ├── admin-events.ts
    ├── admin-audit.ts
    ├── callback.ts
    ├── proxy-call.ts        # /api/{account}/call 通用入口
    ├── menu.ts
    ├── message.ts
    ├── material.ts
    ├── comment.ts
    ├── publish.ts
    ├── user.ts
    ├── datacube.ts
    └── misc.ts              # qrcode / shorturl / ticket / callback-ip / quota
```

### 3.3 其他改动

| 文件 | 改动 |
|---|---|
| `tsconfig.json` | `include` 增加 `packages/wechat-mp/src/**/*.ts` |
| `.env.example` | 增加 `WECHAT_MASTER_KEY` / `WECHAT_ADMIN_KEY` 等（见 §14） |
| `types/endpoints.json` | `pnpm run cbf types` 重新生成 |
| `docs/architecture.md` | 「现有函数」表增加 `wechat/` 一行 |
| `docs/deployment.md` | 「集合与索引」与「网关路由」补 `wx_*` 与 `/wechat` |
| `packages/runtime/README.md` | 补 `renderRawResponse` 与 `render` 钩子 |

## 4. 数据模型（NoSQL）

所有写操作检查返回值，不使用平台 TTL 能力（与 `cb_*` 一致，用 `expireAt` + 条件删除治理）。

| 集合 | 主键 `_id` | 关键字段 | 索引 / TTL |
|---|---|---|---|
| `wx_accounts` | `alias`（小写字母数字下划线连字符，2–32） | `appid`、`appName`、`type`(subscription/service/test)、`appSecretCipher`、`tokenCipher`、`aesKeyCipher`、`msgMode`(plain/compatible/safe)、`status`、`remark`、`createdAt`、`updatedAt`、`verifiedAt` | 唯一索引 `appid`；`status` |
| `wx_tokens` | `{appid}_access_token` / `{appid}_jsapi_ticket` | `appid`、`kind`、`tokenCipher`、`expiresAt`、`receivedAt`、`lockUntil`、`lockOwner`、`failCount`、`lastErrorCode`、`updatedAt` | 主键；`expiresAt` |
| `wx_replies` | `{alias}_reply_{uuid}` | `account`、`matchType`、`keyword`、`replyType`、`payload`、`priority`、`enabled`、`createdAt`、`updatedAt` | 组合 `account + enabled + priority` |
| `wx_events` | `MsgId` 或 `{sha1(from+createTime+event)}` | `account`、`appid`、`msgType`、`event`、`fromUser`、`toUser`、`content`、`rawDigest`、`createTime`、`receivedAt`、`expireAt` | TTL 30 天（`expireAt` 条件删除）；`account + createTime` |
| `wx_audit_logs` | `requestId` | `account`、`capability`、`method`、`path`、`status`、`errcode`、`durationMs`、`clientIp`、`keyId`、`createdAt`、`expireAt` | TTL 30 天；`account + createdAt` |
| `wx_users` | `{appid}_{openid}` | `openid`、`subscribeScene`、`lastMsgAt`、`lastEvent`、`tags` | 组合 `appid + lastMsgAt` |
| `wx_meta` | `wechat-platform` | `collections`、`initializedAt`、`schemaVersion` | 单文档 |

集合名统一在 `cloudfunctions/wechat/lib/constants.ts` 声明（不得出现在 runtime）。

## 5. 多账号与凭证管理

### 5.1 账号写入

`POST /wechat/admin/accounts`

```json
{
  "alias": "main",
  "appid": "wx1234567890abcdef",
  "appName": "示例服务号",
  "type": "service",
  "appSecret": "…",
  "token": "…",
  "encodingAesKey": "43位",
  "msgMode": "safe",
  "remark": "生产主号"
}
```

流程：
1. 校验 alias 格式与 appid 格式（`^wx[0-9a-f]{16}$`）；`token` 长度 3–32；`encodingAesKey` 必须 43 位 base64url。
2. `where({ appid }).count() > 0` 且 `_id !== alias` → 409 `ACCOUNT_APPID_EXISTS`。
3. `secret-box.seal()` 加密三个敏感字段后 `set` 写入（新增用 `add({ _id })` 以拿到主键冲突；更新用 `doc(alias).update({ $set })`，符合 pgdoc 兼容约定）。
4. 返回仅含掩码字段：`appSecretMask: "wx****ef"`、`hasAesKey: true`；**永不回显明文**。

### 5.2 字段加密（`lib/secret-box.ts`）

- 算法：AES-256-GCM，随机 12 字节 IV，输出 `v1.{iv}.{ciphertext}.{tag}`（base64url）。
- 主密钥：`WECHAT_MASTER_KEY`（32 字节 base64），解密顺序「当前 → `WECHAT_MASTER_KEY_NEXT`」，与 `CLOUDBASE_MASTER_KEY` 双槽约定一致。
- 轮换：新增写入统一用当前密钥；提供 `POST /wechat/admin/accounts/reencrypt`（管理员手工触发）批量重加密。
- 不打印、不回显、不写日志；日志只记 `digestPrefix(sha256(appid))`。

### 5.3 账号解析（守卫）

路径 `/api/{account}/…`、`/callback/{account}` 的 `{account}` 先按 `alias` 查，未命中再按 `appid` 查（便于第三方直接用 appid 调用）。结果写入 `scope.account` / `scope.appid`，60 秒进程内 TTL 缓存，写操作主动失效。

### 5.4 生命周期

`status=disabled` 时管理面只允许读与 `enable` 操作；代理面与回调直接 403 `ACCOUNT_DISABLED`。删除账号同时删除 `wx_tokens` 对应文档。

## 6. access_token / jsapi_ticket 缓存与刷新

### 6.1 分层

| 层 | 介质 | TTL | 作用 |
|---|---|---|---|
| L1 | 进程内 `createTtlCache` | 5 s | 减少 DB 读，容忍实例内多请求 |
| L2 | `wx_tokens` 文档 | `expires_in - 300` s | 跨实例共享，唯一权威 |
| L3 | 微信侧 | 7200 s | 上游 |

### 6.2 刷新状态机（伪代码）

```ts
async function getToken(account, kind, { force = false }): Promise<string> {
    const docId = `${account.appid}_${kind}`
    const now = Date.now()
    if (!force) {
        const hit = local.read(docId)
        if (hit.fresh && hit.fresh.expiresAt - now > SAFETY_MS) return hit.fresh.token
    }
    let record = await store.getToken(docId)
    if (record && !force && record.expiresAt - now > SAFETY_MS) { local.set(docId, record); return decrypt(record) }

    if (await store.tryLock(docId, requestId, now + LOCK_MS)) {          // where lockUntil < now → update
        try {
            const resp = kind === 'access_token'
                ? await stableToken(account, { forceRefresh: force })
                : await jsapiTicket(account)
            await store.saveToken(docId, seal(resp.token), Date.now() + (resp.expiresIn - SAFETY_S) * 1000)
            return resp.token
        } catch (error) {
            await store.markTokenFailure(docId, errorCodeOf(error))      // failCount++ / backoff
            if (record) return decrypt(record)                            // 降级 stale
            throw error
        }
    }

    for (let i = 0; i < 3; i += 1) {                                     // 未抢到锁：等新值
        await sleep(300)
        record = await store.getToken(docId)
        if (record && record.receivedAt > now && record.expiresAt - Date.now() > SAFETY_MS) return decrypt(record)
    }
    if (record) return decrypt(record)
    throw new WechatApiError({ code: 'TOKEN_BUSY', retryable: true, retryAfterSeconds: 1 })
}
```

参数：`SAFETY_MS = 300_000`（提前 5 分钟）、`LOCK_MS = 15_000`、退避 `min(60s, 2^failCount)`。

### 6.3 失效重试（业务调用侧）

微信返回 `40001` / `40014` / `42001` 时：
1. `store.expireToken(docId)`（置 `expiresAt = 0`，保留 stale）。
2. `getToken(..., { force: true })` 一次。
3. 重放原请求一次；仍失败抛出 `WechatApiError`（不再重试）。
4. 连续 5 次刷新失败 → 熔断 60 秒（`createCircuitBreaker` + `wx_tokens` 记录），期间请求快速失败 `TOKEN_CIRCUIT_OPEN`。

### 6.4 关键取舍

- 默认 `POST /cgi-bin/stable_token`，`force_refresh` 与 `force` 参数联动；不稳定时回落 `GET /cgi-bin/token`（由 env `WECHAT_TOKEN_MODE=stable|normal` 控制，默认 `stable`）。
- **永不把 token 返回给调用方**：代理面由服务端注入 `?access_token=`，管理面只返回 `expiresAt` / `stale` / `failCount` 元信息。

## 7. 接口路由清单

统一前缀 `/wechat`。所有 JSON 响应为六字段包络；`raw` 标记的返回二进制或文本。

### 7.1 健康

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/wechat/health` | 存活、`WECHAT_MASTER_KEY` 就绪、集合可读、账号数量（不含敏感值） |

### 7.2 管理面（Bearer AdminKey）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/wechat/admin/accounts` | 账号列表（脱敏） |
| POST | `/wechat/admin/accounts` | 新增或整字段更新 |
| GET | `/wechat/admin/accounts/{account}` | 详情（脱敏） |
| PATCH | `/wechat/admin/accounts/{account}` | 局部更新（remark / status / msgMode） |
| DELETE | `/wechat/admin/accounts/{account}` | 删除账号与令牌 |
| POST | `/wechat/admin/accounts/{account}/verify` | 用当前凭证请求一次 token，校验并写 `verifiedAt` |
| GET | `/wechat/admin/tokens/{account}` | 令牌元信息（`expiresAt` / `stale` / `failCount`，无明文） |
| POST | `/wechat/admin/tokens/{account}/refresh` | 强制刷新（`kind=access_token|jsapi_ticket`，默认前者） |
| GET | `/wechat/admin/replies` | 规则列表（按 `account` 过滤） |
| POST | `/wechat/admin/replies` | 新增规则 |
| PATCH | `/wechat/admin/replies/{id}` | 启停 / 改优先级 |
| DELETE | `/wechat/admin/replies/{id}` | 删除 |
| GET | `/wechat/admin/events` | 事件分页（`account` / `msgType` / `event` / 时间窗） |
| GET | `/wechat/admin/audit` | 调用审计分页 |
| POST | `/wechat/admin/accounts/reencrypt` | 主密钥轮换后的批量重加密 |

### 7.3 微信回调

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/wechat/callback/{account}` | 服务器配置验证，校验 `signature` 后原样返回 `echostr`（`text/plain`） |
| POST | `/wechat/callback/{account}` | 消息与事件推送；明文/兼容/安全模式自适应；返回被动回复 XML 或 `success` |

### 7.4 代理面：通用入口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/wechat/api/{account}/call` | `{ "capability": "menu.create", "params": { … }, "options": { "raw": false } }` |

### 7.5 代理面：语义化端点

**自定义菜单**

| 方法 | 路径 | 微信接口 |
|---|---|---|
| POST / GET / DELETE | `/wechat/api/{account}/menu` | `menu/create`、`menu/get`、`menu/delete` |
| POST | `/wechat/api/{account}/menu/conditional` | `menu/addconditional` |
| DELETE | `/wechat/api/{account}/menu/conditional` | `menu/delconditional` |
| POST | `/wechat/api/{account}/menu/match` | `menu/trymatch` |
| GET | `/wechat/api/{account}/menu/current` | `get_current_selfmenu_info` |

**基础消息**

| 方法 | 路径 | 微信接口 |
|---|---|---|
| POST | `/wechat/api/{account}/messages/custom` | `message/custom/send` |
| POST | `/wechat/api/{account}/messages/typing` | `message/custom/typing` |
| POST | `/wechat/api/{account}/messages/mass` | `message/mass/sendall`（`toAll` / `tagId`）或 `message/mass/send`（`openids`） |
| POST | `/wechat/api/{account}/messages/mass/preview` | `message/mass/preview` |
| GET | `/wechat/api/{account}/messages/mass/{msgId}` | `message/mass/get` |
| DELETE | `/wechat/api/{account}/messages/mass/{msgId}` | `message/mass/delete` |
| GET | `/wechat/api/{account}/messages/custom/records` | `customservice/getrecord` |
| POST | `/wechat/api/{account}/messages/template` | `message/template/send` |
| GET | `/wechat/api/{account}/messages/templates` | `message/template/get_all_private_template` |
| DELETE | `/wechat/api/{account}/messages/templates/{templateId}` | `message/template/del_private_template` |

**素材管理**

| 方法 | 路径 | 微信接口 |
|---|---|---|
| POST | `/wechat/api/{account}/media/temp` | `media/upload`（JSON + base64，见 §8） |
| GET | `/wechat/api/{account}/media/temp/{mediaId}` | `media/get`（raw，默认 JSON 元信息，`?raw=1` 返回二进制） |
| GET | `/wechat/api/{account}/media/temp/{mediaId}/hd` | `media/get/jssdk` |
| POST | `/wechat/api/{account}/media/permanent` | `material/add_material` |
| POST | `/wechat/api/{account}/media/news` | `material/add_news` |
| PUT | `/wechat/api/{account}/media/news/{mediaId}` | `material/update_news` |
| GET | `/wechat/api/{account}/media/permanent/{mediaId}` | `material/get_material`（图文/视频 JSON，图片 raw） |
| GET | `/wechat/api/{account}/media/permanent` | `material/batchget_material`（`type`/`offset`/`count`） |
| DELETE | `/wechat/api/{account}/media/permanent/{mediaId}` | `material/del_material` |
| GET | `/wechat/api/{account}/media/count` | `material/get_materialcount` |
| POST | `/wechat/api/{account}/media/uploadimg` | `media/uploadimg` |

**留言（评论）管理**

| 方法 | 路径 | 微信接口 |
|---|---|---|
| POST | `/wechat/api/{account}/comments/open` / `close` | `comment/open`、`comment/close` |
| GET | `/wechat/api/{account}/comments` | `comment/list`（`msgDataId`/`index`/`begin`/`count`/`type`） |
| POST | `/wechat/api/{account}/comments/mark` / `unmark` | `comment/markelect`、`comment/unmarkelect` |
| POST | `/wechat/api/{account}/comments` | `comment/delete` |
| POST | `/wechat/api/{account}/comments/reply` | `comment/reply/add` |
| DELETE | `/wechat/api/{account}/comments/reply` | `comment/reply/delete` |

**发布能力**

| 方法 | 路径 | 微信接口 |
|---|---|---|
| POST / GET | `/wechat/api/{account}/drafts` | `draft/add`、`draft/batchget` |
| GET / PATCH / DELETE | `/wechat/api/{account}/drafts/{mediaId}` | `draft/get`、`draft/update`、`draft/delete` |
| GET | `/wechat/api/{account}/drafts/count` | `draft/count` |
| POST | `/wechat/api/{account}/publish` | `freepublish/submit` |
| GET | `/wechat/api/{account}/publish/{publishId}` | `freepublish/get` |
| DELETE | `/wechat/api/{account}/publish/articles/{articleId}` | `freepublish/delete` |
| GET | `/wechat/api/{account}/publish` | `freepublish/batchget` |
| GET | `/wechat/api/{account}/publish/articles/{articleId}` | `freepublish/getarticle` |

**用户管理**

| 方法 | 路径 | 微信接口 |
|---|---|---|
| GET | `/wechat/api/{account}/users` | `user/get`（`next_openid`） |
| GET | `/wechat/api/{account}/users/{openid}` | `user/info` |
| POST | `/wechat/api/{account}/users/batch` | `user/info/batchget` |
| PUT | `/wechat/api/{account}/users/{openid}/remark` | `user/info/updateremark` |
| GET / POST / PUT / DELETE | `/wechat/api/{account}/tags` | `tags/get`、`tags/create`、`tags/update`、`tags/delete` |
| GET | `/wechat/api/{account}/tags/{tagId}/users` | `user/tag/get` |
| POST / DELETE | `/wechat/api/{account}/tags/members` | `tags/members/batchtagging`、`batchuntagging` |
| GET | `/wechat/api/{account}/users/{openid}/tags` | `tags/getidlist` |
| GET / POST / DELETE | `/wechat/api/{account}/blacklist` | `tags/members/getblacklist`、`batchblacklist`、`batchunblacklist` |

**数据统计**（统一 `{ "beginDate": "2026-11-01", "endDate": "2026-11-30" }`）

| 方法 | 路径 | 微信接口 |
|---|---|---|
| POST | `/wechat/api/{account}/datacube/users` | `datacube/getusersummary`、`getusercumulate` |
| POST | `/wechat/api/{account}/datacube/articles` | `getarticlesummary`、`getarticletotal` |
| POST | `/wechat/api/{account}/datacube/read` | `getuserread`、`getuserreadhour` |
| POST | `/wechat/api/{account}/datacube/share` | `getusershare`、`getusersharehour` |
| POST | `/wechat/api/{account}/datacube/messages` | `getupstreammsg`（含 hour/week/month/dist 变体） |
| POST | `/wechat/api/{account}/datacube/interfaces` | `getinterfacesummary`、`getinterfacesummaryhour` |

**其它常用**

| 方法 | 路径 | 微信接口 |
|---|---|---|
| POST | `/wechat/api/{account}/qrcode` | `qrcode/create` |
| GET | `/wechat/api/{account}/qrcode/{ticket}` | `showqrcode`（raw 图片） |
| POST | `/wechat/api/{account}/shorturl` | `shorturl` |
| GET | `/wechat/api/{account}/ticket/jsapi` | `ticket/getticket`（走缓存） |
| GET | `/wechat/api/{account}/callback-ip` | `getcallbackip` |
| POST | `/wechat/api/{account}/quota/clear` | `clear_quota` |
| GET | `/wechat/api/{account}/autoreply` | `get_current_autoreply_info` |
| POST | `/wechat/api/{account}/token/refresh` | 服务内刷新（不调微信业务接口） |

> 所有 `method` / `path` 均在 `packages/wechat-mp/src/capabilities.ts` 一处声明；新增能力只改该表 + 一处路由，不改代理核心。路径若与官方文档有差异，只改表即可，便于复核。

## 8. 安全设计

### 8.1 鉴权矩阵

| 面 | 凭据 | 校验方式 | 失败码 |
|---|---|---|---|
| 管理面 | `Authorization: Bearer <AdminKey>` | `WECHAT_ADMIN_KEY` 与 `WECHAT_ADMIN_KEY_NEXT` 双槽，`timingSafeEqual` 常量时间比较 | 401 `AUTH_INVALID` |
| 代理面 | 同上 | 同上 + 账号状态 | 401 / 403 |
| 回调面 | 微信 `signature` / `msg_signature` | `sha1(sort([token, timestamp, nonce(, encrypt)]))` | 401 `CALLBACK_SIGNATURE_INVALID` |
| 健康面 | 无 | 只回配置就绪与计数 | — |

补充：
- 回调可选 `WECHAT_CALLBACK_ALLOWED_CIDRS`（微信服务器 IP 段，定期由 `/cgi-bin/getcallbackip` 核对），默认关闭。
- 管理面可选 `WECHAT_ALLOWED_CIDRS`，复用 `lib/ipGuard.ts` 的 CIDR 判定思路（函数内实现，不进 runtime）。
- 所有写操作要求 `Content-Type: application/json`；不满足直接 415。

### 8.2 防 SSRF / 开放代理

1. `baseUrl` 固定 `https://api.weixin.qq.com`（env 覆盖仅用于本地测试，且只接受 `http(s)://` 绝对地址 + 非内网校验）。
2. 请求路径只能来自 `capabilities.ts` 常量，用户输入只作为 `params` 拼进 body 或 query 白名单字段。
3. 账号从 DB 取，`access_token` 由服务端注入，调用方无法指定。
4. 二进制上传走 JSON + base64（≤ 6 MiB 原始），服务端用内置 `FormData` 构造 multipart 上传，**不解析外部 multipart**，规避边界注入与超大流。
5. 响应二进制透传时设置 `Content-Type` 取微信返回头白名单（`image/*`、`audio/*`、`video/*`、`application/octet-stream`），其余强制 `application/octet-stream`。

### 8.3 限流与配额

| 维度 | 机制 | 默认值 |
|---|---|---|
| 单 key QPS | `createRateLimiter`（实例级） | 20 qps / burst 40 |
| 单 key 分钟窗口 | `createWindowCounter` + `wx_audit_logs` 计数 | 600 次/分钟 |
| 单账号日调用 | 账号 `dailyQuota`（缺省不限制） | 可配 |
| 回调单 openid 频次 | `createWindowCounter` | 60 次/分钟（防刷被动回复） |
| 微信配额 | 遇 `45009` 返回 `retryable` + `retryAfterSeconds`，并打开熔断 | — |

### 8.4 输入与输出

- XML：拒绝 `<!DOCTYPE` / `<!ENTITY` / 外部实体，深度 ≤ 5，节点 ≤ 200，单文本 ≤ 64 KiB，超出 400。
- 规则匹配：仅 `exact` / `prefix` / `contains`，不支持正则（规避 ReDoS）。
- 包络 `error.message` 一律中文映射；`errcode` 原样保留用于排障，**不回显 `errmsg`、堆栈、token、AppSecret、AppID 明文**（AppID 仅在管理面按需返回）。
- 日志字段固定：`requestId / account / capability / status / errcode / durationMs / clientIp / keyId`，文本经 `sanitizeText`。

## 9. 消息推送与事件处理流程

### 9.1 GET 服务器验证

```
签名 = sha1(sort([token, timestamp, nonce]).join(''))
```
校验通过返回 `echostr`（`text/plain; charset=utf-8`，200），否则 401。响应必须是原始字符串，不能带引号（由 `renderRawResponse` 保证）。

### 9.2 POST 处理时序

```
读原始 XML（rawBody）
  ├─ 含 <Encrypt>：验 msg_signature → AES-128-CBC 解密 → 校验 appid → 明文 XML
  └─ 不含：明文直接解析
        ↓
解析消息（MsgType/Event/FromUserName/ToUserName/CreateTime/MsgId/Content/…）
        ↓
幂等占位：wx_events.add({ _id: MsgId 或 sha1(from+createTime+event) })
  ├─ 主键冲突 → 重复推送 → 直接返回 success（不再回复）
  └─ 成功 → 继续
        ↓
落库事件 + 更新 wx_users 最近互动
        ↓
回复决策：wx_replies（exact → prefix → contains，priority 升序）
  ├─ 命中 → 构造被动回复 XML（安全模式则加密）
  └─ 未命中 → 返回 "success"
        ↓
审计记录（异步写，响应前 await，避免实例冻结丢日志）
```

### 9.3 加解密细节（`protocol/msg-crypt.ts`）

- `AESKey = base64decode(EncodingAESKey + '=')`，`IV = AESKey[0..16]`，算法 `aes-128-cbc`，`autoPadding=false`，自行去 PKCS#7。
- 明文结构：`random(16) + msgLen(4, 大端) + msg + appid`。
- 解密后校验尾部 `appid === account.appid`，不匹配 401。
- 签名比较使用 `timingSafeEqual`（先比长度）。
- 加密用于被动回复：`random(16) + msgLen + xml + appid` → PKCS#7 → AES → base64。

### 9.4 回复与超时

- 微信要求 5 秒内响应且最多重试 3 次；处理预算 4 秒。
- 耗时动作（下载素材、调用第三方）**禁止**放在回调链路；需要时落库为待处理事件，由后续定时函数消费（本方案不含，属扩展项）。
- 连续 3 次超时或 5xx 时记录告警日志（`level=warn`）。
- 建议函数配置最小实例数 1，降低冷启动导致的首次超时。

### 9.5 事件类型覆盖

`subscribe` / `unsubscribe` / `SCAN` / `LOCATION` / `CLICK` / `VIEW` / `VIEW_MINIPROGRAM` / `TEMPLATESENDJOBFINISH` / `MASSSENDJOBFINISH` / `WxaMediaCheckResult`（按需）等，统一落 `wx_events`，`CLICK` 与 `subscribe` 可命中关键字回复规则（`replyType` 支持 `text|image|voice|video|music|news`）。

## 10. 关键字回复规则

```json
{
  "account": "main",
  "matchType": "prefix",
  "keyword": "帮助",
  "replyType": "text",
  "payload": { "content": "输入「菜单」查看功能列表" },
  "priority": 10,
  "enabled": true
}
```

匹配顺序：`exact`（全等）→ `prefix`（最长前缀优先）→ `contains`（最长关键词优先）→ 无条件默认规则（`keyword: "*"`，可选）。
回复渲染完全在 `packages/wechat-mp/src/protocol/reply.ts`，XML 特殊字符用 CDATA 包裹并校验长度上限（文本 ≤ 2048 字节，图文 ≤ 10 条）。

## 11. 错误码与包络规范

`wechat` 的业务错误码（`EnvelopeError.code`）：

| code | HTTP | 场景 |
|---|---|---|
| `AUTH_INVALID` | 401 | 管理密钥缺失/错误 |
| `ACCOUNT_NOT_FOUND` | 404 | 账号不存在 |
| `ACCOUNT_DISABLED` | 403 | 账号停用 |
| `ACCOUNT_APPID_EXISTS` | 409 | appid 已绑定其它别名 |
| `CAPABILITY_UNKNOWN` | 400 | 能力名不在白名单 |
| `CAPABILITY_FORBIDDEN` | 403 | 能力被账号类型/权限禁用 |
| `WECHAT_API_ERROR` | 200 | 微信业务错误（`ok:false`，`errcode` 保留） |
| `WECHAT_UNAUTHORIZED` | 200 | 48001 / 40164（无权限、IP 未白名单） |
| `WECHAT_RATE_LIMITED` | 429 | 45009 / 45011 |
| `TOKEN_CIRCUIT_OPEN` | 503 | token 刷新熔断 |
| `CALLBACK_SIGNATURE_INVALID` | 401 | 回调验签失败 |
| `CALLBACK_DECRYPT_FAILED` | 400 | 解密失败或 appid 不匹配 |
| `PAYLOAD_TOO_LARGE` | 413 | 素材 base64 超限 |
| `INTERNAL_ERROR` | 500 | 未识别异常 |

遵循「上游业务错误走 HTTP 200 + `ok:false`；仅传输/准入层失败用 4xx/5xx」（`docs/architecture.md` 113 行）。

## 12. 实施步骤（里程碑，可直接排期）

### 阶段 0：runtime 双出口（0.5 天）
1. `response.ts` 加 `renderRawResponse` + 导出。
2. `app-factory.ts` 加 `render` 钩子（默认不变）。
3. 单测：`__tests__/unit/middleware/render-raw-response.test.ts`。
4. 更新 `packages/runtime/README.md`。
5. 验证：`pnpm run typecheck && pnpm run test && pnpm run check:standards`。

### 阶段 1：微信域包（1.5 天）
1. `packages/wechat-mp/src/` 七个模块。
2. 单测：XML 解析边界、加解密官方测试向量、能力表完整性、规则匹配。

### 阶段 2：函数骨架与账号/令牌（1.5 天）
```bash
pnpm run cbf template scaffold wechat --template event-function
```
然后按 §3.2 重组目录（`template scaffold` 只用于生成五件套骨架，路由与 lib 按方案替换），`function.config.ts` 改为 http 触发。
3. 实现 `config` / `constants` / `store` / `secret-box` / `account.service` / `token.service`。
4. 路由：health、admin-accounts、admin-tokens。

### 阶段 3：代理面（2 天）
5. `gateway.ts` + `capabilities.ts` + 九组语义化路由。
6. 审计落库与限流。

### 阶段 4：回调与关键字回复（1.5 天）
7. `callback.service` + `msg-crypt` + `reply.service` + 事件落库。

### 阶段 5：验证与部署（1 天）
8. 生成契约、门禁、构建、冒烟、网关路由、微信后台配置。

## 13. 测试与验收清单

| 项 | 方式 | 通过标准 |
|---|---|---|
| 渲染出口 | 单测 | XML 无引号包裹；base64 正确；安全头保留 |
| XML 解析 | 单测 | 拒绝 DOCTYPE/ENTITY；超深/超宽 400；CDATA 正确 |
| 加解密 | 单测 | 与官方示例向量一致；appid 不匹配拒绝 |
| token 并发 | 单测（内存桩） | 10 并发只触发 1 次上游刷新 |
| token 降级 | 单测 | 上游 500 时返回 stale 且标记 degraded |
| 失效重试 | 单测 | 40001 后强制刷新并重放一次 |
| 能力白名单 | 单测 | 未知能力 400；路径不可注入 |
| 幂等 | 单测 | 同 MsgId 第二次直接 success |
| 管理鉴权 | 单测 | 无 key 401；错 key 401；双槽轮换可用 |
| 回调 GET | 集成/手工 | 微信后台保存配置成功 |
| 关注与文本回复 | 手工 | 5 秒内收到被动回复 |
| 菜单/素材/草稿 | 手工 | 微信后台可见或返回 `errcode=0` |
| 限流 | 压测 | 超限返回 429 + `retryAfterSeconds` |
| 门禁 | CI | `check:standards` / `typecheck` / `test` / `verify:bundle` 全绿 |

## 14. 部署与运行说明

### 14.1 环境变量（`.env`）

```env
# 复用既有
CLOUDBASE_ENV_ID=
CLOUDBASE_REGION=ap-shanghai
CLOUDBASE_APIKEY=
CLOUDBASE_MASTER_KEY=

# 新增（构建期必填，缺失即中止）
WECHAT_MASTER_KEY=            # openssl rand -base64 32，加密 AppSecret/AESKey/token
WECHAT_ADMIN_KEY=             # openssl rand -hex 32，管理面 Bearer

# 可选
WECHAT_MASTER_KEY_NEXT=
WECHAT_ADMIN_KEY_NEXT=
WECHAT_TOKEN_MODE=stable      # stable | normal
WECHAT_REQUEST_TIMEOUT_MS=15000
WECHAT_ALLOWED_CIDRS=
WECHAT_CALLBACK_ALLOWED_CIDRS=

# 构建白名单
CLOUDBASE_FUNCTIONS=wechat
```

### 14.2 构建与部署

```bash
pnpm run cbf types
pnpm run check:standards
pnpm run typecheck && pnpm run test
pnpm run build && pnpm run verify:bundle
pnpm run deploy

tcb routes add -e <envId> -d '{"domain":"*","routes":[{"path":"/wechat","upstreamResourceType":"WEB_SCF","upstreamResourceName":"wechat","upstreamResourceVersion":"$LATEST","enablePathTransmission":true}]}'
```

`function.config.ts`：

```ts
export default defineFunctionConfig({
    name: 'wechat',
    timeout: 60,
    memorySize: 1024,
    runtime: 'Nodejs24.11',
    triggers: [{ type: 'http', path: '/wechat' }],
    envKeys: ['CLOUDBASE_REGION', 'CLOUDBASE_ENV_ID', 'CLOUDBASE_APIKEY',
              'WECHAT_MASTER_KEY', 'WECHAT_ADMIN_KEY'],
    optionalEnvKeys: ['WECHAT_MASTER_KEY_NEXT', 'WECHAT_ADMIN_KEY_NEXT',
                      'WECHAT_TOKEN_MODE', 'WECHAT_REQUEST_TIMEOUT_MS',
                      'WECHAT_ALLOWED_CIDRS', 'WECHAT_CALLBACK_ALLOWED_CIDRS'],
    sync: 'optional',
})
```

### 14.3 初始化账号与微信后台配置

```bash
curl -X POST https://<env>.service.tcloudbase.com/wechat/admin/accounts \
  -H "Authorization: Bearer $WECHAT_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"alias":"main","appid":"wx...","appSecret":"...","token":"...","encodingAesKey":"...","msgMode":"safe"}'

curl -X POST https://<env>.service.tcloudbase.com/wechat/admin/accounts/main/verify \
  -H "Authorization: Bearer $WECHAT_ADMIN_KEY"
```

微信公众平台「服务器配置」：
- URL：`https://<env>.service.tcloudbase.com/wechat/callback/main`
- Token：与账号 `token` 一致
- EncodingAESKey：与账号 `encodingAesKey` 一致
- 消息加解密方式：安全模式（推荐）/ 兼容 / 明文（账号 `msgMode` 需一致）

### 14.4 本地联调

```bash
pnpm run cbf dev --only wechat -w --port 3000
# 本地模拟回调
curl "http://127.0.0.1:3000/wechat/callback/main?signature=...&timestamp=...&nonce=...&echostr=hello"
# 本地模拟代理调用
curl -X POST "http://127.0.0.1:3000/wechat/api/main/call" \
  -H "Authorization: Bearer $WECHAT_ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"capability":"menu.get"}'
```

冒烟：`pnpm run cbf smoke --only wechat`（只判 5xx、缺安全头、包络缺失）。

## 15. 运维与可观测

| 项 | 方案 |
|---|---|
| 结构化日志 | `createConsoleRequestLogger('wechat')`，`onCompleted` 输出单行 JSON |
| 审计 | `wx_audit_logs` 30 天，`shouldAwaitCompletion: true` 防冻结丢写 |
| 告警信号 | `TOKEN_CIRCUIT_OPEN` 次数、`WECHAT_RATE_LIMITED` 比例、回调 5xx 率、`verify` 失败 |
| 清理 | `expireAt < now` 条件删除（事件/审计/用户） |
| 密钥轮换 | 双槽主密钥 + `reencrypt` 接口；轮换完成后移除旧值 |
| 配额巡检 | `GET /wechat/api/{account}/callback-ip` 与微信后台 IP 白名单比对（手工） |

## 16. 风险、限制与非目标

**限制**
1. 素材上传 ≤ 6 MiB（Web 适配层 8 MiB 硬限，留余量）；更大文件请走云存储直传，不在本服务范围。
2. 回调链路 4 秒预算，重活需异步化（本方案不含定时消费函数）。
3. 群发、模板消息、评论等接口依赖公众号类型与认证状态，未开通返回 `48001`，属预期业务错误。
4. 微信接口路径与字段以官方文档为准，集中在 `capabilities.ts` 维护，变更成本最低。

**非目标**
- 微信第三方平台（开放平台授权代管）模式。
- 小程序、微信支付、企业微信。
- 基于 Web 协议的个人号（`wechaty` / `wechat4u` 一类，违反平台规则，明确不采用）。
- 消息队列与异步事件消费（可作为下一阶段独立函数）。

## 17. 参考案例与借鉴点

| 项目 | 借鉴 |
|---|---|
| `node-wechat/wechat-api` | Token 管理器单点刷新 + 失效自动重试；API 分组封装 |
| `wechatpy`（Python） | `WXBizMsgCrypt` 与事件分发解耦；消息处理器注册表 |
| 微信官方 `WXBizMsgCrypt` 示例（Java/PHP/Python） | AES-128-CBC、PKCS#7、长度字段的字节级对齐 |
| `node-wechat`（Koa 中间件版） | 回调走中间件链而非单函数 if-else |
| `FastWeixin`（Java） | 接口常量表集中维护（本方案 `capabilities.ts` 同思路） |
| `wechaty` / `wechat4u` | 明确不采用：Web 协议非官方接口，封号与合规风险 |

## 18. 实施记录

本节记录落地时与前述设计的差异，保持文档与实际代码一致。

### 18.1 runtime 双出口

- 新增 `renderRawResponse`：从基线头中剔除 `Content-Type` 后合并附加头，再写入显式声明的类型；非法类型回落 `application/octet-stream`。
- `createHttpFunction` 新增可选 `render` 钩子；钩子抛错时回落 **500 + 六字段兜底包络**，而不是用业务载荷直接序列化（原始载荷不是包络形状）。
- 单测覆盖：类型覆盖、控制字符回落、安全基线不可削弱、base64 标志、钩子抛错兜底。

### 18.2 域包与函数结构

- `packages/wechat-mp/src` 按设计实现；能力表实际登记 80 余项，覆盖菜单、消息、素材、评论、草稿与发布、用户与标签、数据统计、二维码、短链、ticket、回调 IP、配额与自动回复。
- 函数新增两个设计外文件：`lib/ip.ts`（来源白名单判定）与 `routes/shared.ts`（能力路由工厂、分页与上传解码）。
- 管理面拆为 `routes/admin-accounts.ts`、`admin-tokens.ts`、`admin-replies.ts`、`admin-events.ts`、`admin-audit.ts`，按资源而非按能力分文件。

### 18.3 路由差异

- 发布删除由 `DELETE /publish/{articleId}` 改为 `DELETE /publish/articles/{articleId}`：路由表禁止「同形态不同参数名」，与 `GET /publish/{publishId}` 冲突会在注册期 fail-fast。
- 数据统计按子路径细分（如 `/datacube/users/cumulate`、`/datacube/messages/dist/week`），不让调用方靠 body 字段切换能力。
- 群发端点 `/messages/mass` 按 `openids` 是否存在动态选择 `message.mass.send` 或 `message.mass.sendAll`。

### 18.4 上传与二进制

- 上传统一为 JSON + base64（≤ 6 MiB 原始字节），由服务端用内置 `FormData` 构造 multipart；支持 `description` 附加表单字段（视频永久素材）。
- 获取素材与二维码默认返回元信息，`?raw=1` 返回二进制（base64 输出 + `isBase64Encoded`）。

### 18.5 审计与日志

- 审计在入口 `onCompleted` 统一写入，覆盖成功、业务失败与原始响应分支；写入失败经 `runSideEffectSafely` 降级，不阻断响应。
- 开启 `shouldAwaitCompletion`，确保云函数返回前审计落库。

### 18.6 验证结果

| 项 | 结果 |
|---|---|
| `pnpm run lint` | 0 错误 |
| `pnpm run typecheck` | 0 错误 |
| `pnpm run test` | 24 文件 434 项通过（新增 39 项） |
| `pnpm run check:standards` | 13 项规则 0 问题 |
| `pnpm run build` + `verify:bundle` | 2 个函数 0 失败（wechat 120.2 KiB / gzip 35.6 KiB） |

构建验证使用临时注入的测试密钥，验证结束后已用备份恢复 `.env`，仓库内不保留任何真实或测试凭据。

## 19. 审计修复记录

按 `packages/wechat-mp` 审计报告的完整修复顺序实施：

| 编号 | 修复 |
|---|---|
| P0-1 | `multipart` 能力的 `type` 等标量参数改为拼入 URL 查询串；素材上传不再缺少必填 `type` |
| P1-1 | 请求增加 `redirect: 'error'`，防止带 `access_token` 的 URL 随重定向外泄 |
| P1-2 | XML 闭合标签查找跳过 CDATA 段，用户文本含 `</xml>` / `</Content>` 不再截断解析；标签属性直接拒绝 |
| P1-3 | 函数层 `saveToken` 改用域包 `nextExpiresAt`，移除硬编码的 300 秒魔法数 |
| P1-4 | 令牌失效码判定统一到 `errors.ts` 的 `isTokenInvalidCode`，删除重复实现 |
| P2-1 | `WechatApiError.is` 改为纯形状判定，不再依赖 `instanceof` |
| P2-2 | 删除无消费者导出：`WechatCredentials`、`TokenSnapshot`、`WechatApiErrorPayload`、`EncryptedEnvelope`、`buildFlatXml`、`isPermissionCode`、`isTokenInvalidErrcode`；`messageOfErrcode` 与 `DEFAULT_XML_LIMITS` 从汇总出口收敛为包内使用 |
| P2-3 | 被动回复新增 `transfer_customer_service`（转人工客服）类型 |
| P2-4 | 素材 ID、标题、描述、音乐与图文链接增加字节上限校验 |
| P2-5 | 客户端构造期校验超时（100–60000 毫秒整数）与接口域名 |
| P2-6 | 见 P1-2：带属性标签拒绝 |
| P2-7 | 能力表补 `message.mass.speed.get/set`、`message.template.subscribe`，可通过 `/call` 调用 |
| P2-8 | HTTP 非 2xx 先判状态再读响应体，二进制错误体不再误归为 JSON 解析失败 |

新增 7 项回归测试，覆盖 multipart 参数、重定向选项、CDATA 闭合标签、属性拒绝、超长字段、转人工回复与非法客户端配置。

## 20. 优化规则修复记录

按「优化」规则对 `packages/wechat-mp` 做四维度审查后实施 5 项 minor 修复：

| 项 | 修复 |
|---|---|
| C1 控制字符 | `decodeText` 的数字实体过滤增加 `0x7F–0x9F` 区间，与运行时 `sanitizeText` 对齐 |
| 类型精确性 | `buildRequestBody` / `collectQuery` 的 `spec` 参数由 `{ body: string }` 收窄为 `WechatBodyKind` 联合 |
| 匹配性能 | `matchReplyRule` 从三次 filter + 排序改为单次遍历选最优（O(n)），优先级语义不变 |
| 解密上界 | `decryptMessage` 增加 256 KiB base64 长度上限，拒绝超大密文 |
| 回复时间 | `buildReplyXml` 校验 `now` 必须为正整数，避免生成 `<CreateTime>NaN</CreateTime>` |

5 项 suggestion 仅标注未改：CDATA 区间重复扫描、能力名未缓存、私有 `isRecord` 重复、穷尽 switch 的 default、`45033` 通用文案。

新增 3 项回归测试（C1 实体、超长密文、非法时间），累计 39 项公众号相关测试。

## 21. 重构实施记录

按「重构」规则完成 5 项结构重构，对外 API 与行为均不变：

| 项 | 结果 |
|---|---|
| R1 | 传输契约（`WechatCallOptions` / `WechatCallResult` / `WechatClient` / `WechatFetch` / `WechatClientOptions` / `WechatUploadPart`）集中到 `types.ts`；`client.ts` re-export 保持 API 兼容 |
| R2 | 新增 `protocol/request.ts`（`buildWechatRequest`）与 `protocol/response.ts`（`parseWechatResponse`）；`client.ts` 只保留 fetch 生命周期与超时信号 |
| R3 | `protocol/msg-crypt.ts` 拆为 `signature.ts`（5 个签名函数）与 `aes-crypt.ts`（解密 / 加密），加密模块单向依赖签名模块 |
| R4 | `protocol/xml.ts` 拆为 `xml-parser.ts`（解析 + 限额）与 `xml-builder.ts`（CDATA 生成）；`reply.ts` 改从生成模块导入 |
| R5 | `errors.ts` 内提取私有 `newCodeError` 工厂，`fromErrcode` 四个分支只保留分类判定 |

验证：ESLint 0 错误、typecheck 0 错误、定向单测 33 项通过、全量单测 24 文件 434 项通过、standards 13 项 0 问题。
