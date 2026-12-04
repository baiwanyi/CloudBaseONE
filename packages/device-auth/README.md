# 设备鉴权域共享包

承载**仅供云函数共用的设备鉴权能力**，与 `packages/runtime` 的分工是：

| 包 | 允许业务语义 | 典型内容 |
|---|---|---|
| `packages/runtime` | 否 | HTTP 事件归一、响应出口、守卫链、安全原语、缓存、包络、错误归一、日志、通用环境探针 |
| `packages/device-auth` | 是 | 设备鉴权域（配对、会话、验签、授权、失败锁定）、`cb_*` 集合名、`cloudbase.*` 默认动作 |

## 目录

```
packages/device-auth/
└── src/                # 设备鉴权域（index / service / verify / session-manager / signature / authorization / crypto / errors / lockout / types / constants / messages）
```

## 边界

- **不读取 `process.env`**：主密钥、签名窗口、默认动作由云函数的 `lib/config.ts` 注入。
- 不引用 `cloudfunctions/`，也不被 `packages/runtime` 反向引用。
- 档案读取降级（`AuthContext.isDegraded`）只影响写操作：签发会话、续期、登出、吊销设备等调用方必须先调用 `assertNotDegraded`，只读端点可直接放行。
- 集合名与错误文案以现网口径为准；`DeviceAuthConfig.defaultActions` 已支持注入。

## 接入

```ts
import { createDeviceAuthLifecycle, createDeviceAuthVerification } from '../../packages/device-auth/src'
```

集合名通过 `DeviceAuthConfig.collections` 由调用方注入，域内不持有具体集合名；cloudbase 函数按自身集合命名空间注入。

失败锁定状态通过 `DeviceAuthConfig.lockoutStore` 必填注入（`LockoutStore` 契约：读取、建零值、条件自增、条件更新、无条件更新、删除）。锁定必须跨实例共享，域内不提供实例内存实现；存储读失败按未锁定放行（fail-open），HMAC 与配对码熵是主防线。
