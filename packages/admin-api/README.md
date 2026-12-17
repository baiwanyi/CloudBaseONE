# CloudBase 管理面能力包（`cloudbaseone/admin-api`）

CloudBase 管理 API 与云开发用量聚合的源码包：TC3 签名调用、环境/套餐/资源点用量查询、缓存与熔断编排。零第三方运行时依赖，仅依赖 Node 内置 `node:crypto` 与全局 `fetch`。

包内不读取 `process.env`、不访问数据库；环境与凭据经配置对象传入，缓存与熔断存储由调用方注入。

## 接入方式

```ts
import { callTcbApi, createUsageCircuitBreaker, createUsageService } from 'cloudbaseone/admin-api'
```

函数内按相对路径导入：`packages/admin-api/src`。

## API

| 导出 | 说明 |
|------|------|
| `callTcbApi<T>(config, action, params?)` | TC3-HMAC-SHA256 签名调用 `tcb.tencentcloudapi.com`，20 秒超时；HTTP 非 2xx 与 `Response.Error` 统一抛错，不回显上游原文 |
| `createUsageCircuitBreaker(circuitStore)` | 创建用量查询专用熔断器：网络错误连续 3 次打开 30 秒、限频类打开 60 秒、半开探测 10 秒；作用域名规范化为字母数字与连字符 |
| `createUsageService(options)` | 用量服务：`getInfo({ force? })` 聚合环境、套餐、资源点与模块消耗；普通调用 15 分钟缓存，force 至少间隔 60 秒打上游 |
| `classifyUpstreamFailure(error)` | 上游失败分类：`network` / `quota` / `permission` / `business` |
| `createUsageService` 选项 | `config`（`TcbApiConfig`）、`cache`（`UsageKvStore`：`read/write` 单键存储）、`breaker`（`CircuitBreaker`） |

## 用量服务行为

- 缓存记录形状为 `{ type: 'current', data, createdAt }`，只缓存 `isLive=true` 的真实数据，`data` 写入前做 DTO 白名单收窄。
- 凭据缺失（`secretId` 或 `secretKey` 为 `null`）、熔断打开、上游失败或超时一律返回 `isLive=false` 的降级快照，`fetchedAt=0`，不写缓存。
- 熔断状态回写失败只降级，不影响本次响应。
- 缓存读写失败视为未命中/跳过写回，不影响主流程。
