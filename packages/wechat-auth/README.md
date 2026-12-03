# 微信公众号业务共享包

承载**仅供微信公众号相关云函数共用**的业务能力，与 `packages/runtime` 的分工是：

| 包 | 允许业务语义 | 典型内容 |
|---|---|---|
| `packages/runtime` | 否 | HTTP 事件归一、响应出口、守卫链、安全原语、缓存、包络、错误归一、日志、通用环境探针 |
| `packages/wechat-auth` | 是 | 设备鉴权域（配对、会话、验签、授权、失败锁定）、`wx_*` 集合名、`cloudbase.*` 默认动作、构建期动作数量快照 |

## 目录

```
packages/wechat-auth/
├── src/                # 设备鉴权域（index / service / verify / session-manager / signature / crypto / lockout / constants / messages）
└── src/action-manifest.ts   # 构建期生成的动作数量快照（勿手改）
```

## 边界

- **不读取 `process.env`**：主密钥、签名窗口、默认动作由云函数的 `lib/config.ts` 注入。
- 不引用 `cloudfunctions/`，也不被 `packages/runtime` 反向引用。
- 集合名与错误文案以现网口径为准；`DeviceAuthConfig.defaultActions` 已支持注入。

## 接入

```ts
import { createDeviceAuthLifecycle, createDeviceAuthVerification } from '../../packages/wechat-auth/src'
import { ACTION_COUNT } from '../../packages/wechat-auth/src/action-manifest'
```

后续若出现第二个消费方，再把 `DEVICE_AUTH_COLLECTIONS` 提升为可注入配置；当前保持单一默认值，避免过早抽象。
