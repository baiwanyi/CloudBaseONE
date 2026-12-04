# 微信公众号域包（@cbf/wechat-mp）

公众号协议与接口能力的源码包：能力白名单、HTTP 客户端、受限 XML、消息加解密、被动回复与关键字匹配。零第三方运行时依赖，只依赖 Node 内置 `node:crypto` 与全局 `fetch` / `FormData`。

包内不读取 `process.env`、不访问数据库、不引用任何云函数目录；账号凭据、存储与刷新编排由调用方注入。

## 接入方式

按汇总出口导入，不直接引用内部文件：

```ts
import {
    createWechatClient,
    decryptMessage,
    parseXml,
    matchReplyRule,
    WechatApiError,
} from '../../packages/wechat-mp/src'
```

## 模块

| 模块 | 职责 |
|---|---|
| `capabilities` | 能力白名单：能力名 → 接口路径、方法、请求体形态、是否需要 token |
| `client` | 按能力调用微信接口：持有配置、发起 fetch 并与协议层协作 |
| `errors` | `WechatApiError`、errcode 分类（令牌失效 / 权限 / 配额 / 网络 / 业务）与中文文案 |
| `protocol/request` | 请求构造：能力声明与参数 → URL 查询串、JSON 或 multipart |
| `protocol/response` | 响应解析：HTTP 状态、errcode 归一与二进制分流 |
| `protocol/xml-parser` | 受限 XML 解析：拒绝危险声明与超限输入 |
| `protocol/xml-builder` | CDATA 片段生成：转义 `]]>` 防注入 |
| `protocol/signature` | SHA1 签名计算与常量时间比较 |
| `protocol/aes-crypt` | AES-128-CBC 解密与被动回复加密 |
| `protocol/reply` | 被动回复 XML 渲染（text / image / voice / video / music / news / 转人工客服） |
| `rules` | 关键字规则匹配：精确 → 最长前缀 → 最长包含 |
| `token` | 令牌过期判定、提前刷新窗口、并发锁与退避参数 |

## 客户端

```ts
const client = createWechatClient({ baseUrl: 'https://api.weixin.qq.com', timeoutMs: 15_000 })
const result = await client.call({
    capability: 'menu.get',
    accessToken,
})
```

- `capability` 必须是 `CapabilityName` 联合中的键；未登记能力在调用前即被拒绝。
- `query` 能力的参数只接受字符串、数字与布尔值；对象与数组必须使用 `json` 能力。
- `multipart` 能力需提供 `upload`：`{ field, filename, contentType, data }`，`data` 为解码后的字节。
- 微信返回 `errcode !== 0` 时抛 `WechatApiError`，`errcode` 与分类可直接用于决定刷新令牌或熔断。

## 协议

```ts
// 服务器配置验证
verifySignature(config, signature, timestamp, nonce)

// 安全模式：验签 → 解密 → 校验 appid
verifyMsgSignature(config, msgSignature, timestamp, nonce, encrypt)
const xml = decryptMessage(config, encrypt)

// 被动回复：加密后按微信要求组装响应 XML
const encrypted = encryptMessage(config, replyXml)
```

`config` 为 `{ token, encodingAesKey, appid }`；`encodingAesKey` 必须是 43 位标准 base64 字符。

## 约束

- XML 解析拒绝 `DOCTYPE` 与实体声明，限制总长 64 KiB、节点 200、嵌套 5 层、单文本 16 KiB。
- 关键字规则不支持正则，规避回溯型拒绝服务。
- 文本回复上限 2048 字节，图文回复 1–10 条，素材 ID / 标题 / 描述 / 链接均有字节上限，超出抛输入错误而非截断。
- 客户端不跟随重定向（`redirect: 'error'`），不接受调用方传入的 URL；新增接口只改 `capabilities.ts`。
- `multipart` 能力的 `type` 等标量参数按微信要求走 URL 查询串，文件体走 multipart 表单。
- 构造客户端时校验超时（100–60000 毫秒整数）与接口域名，非法配置直接抛错。
