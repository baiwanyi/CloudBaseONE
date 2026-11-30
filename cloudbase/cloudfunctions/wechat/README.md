# wechat 云函数

公众号 API 中转的业务函数：对外 12 个平台端点 + 57 个业务动作，业务动作统一经 `/v1/invoke` 单入口复用。
完整接口与部署说明见 [`../../README.md`](../../README.md)。

## 目录

| 文件 | 职责 |
|------|------|
| `index.ts` | 事件入口：作用域、守卫链、分发、错误归一、请求日志 |
| `api.ts` | 端点契约（方法、鉴权模式、入参、响应字段），运行时只读元数据 |
| `types.ts` | 纯类型声明：包络（复用 `shared`）、集合记录、动作规则、日志事件 |
| `lib/actionRegistry.ts` | 动作表（表内即白名单）与上游 URL 拼接 |
| `lib/config.ts` | **唯一**读取 `process.env` 的模块，启动期解析并冻结配置 |
| `lib/repository.ts` | 数据库访问与只读缓存兜底，`updateWhere` 是 CAS 唯一判据 |
| `lib/{authentication,session,accessToken,admission,ipPolicy,circuit,forward,logger}.ts` | 鉴权、会话、令牌刷新、配额与限流、IP 名单、熔断、上游转发、日志落库 |

## 入口编排顺序

守卫（体积 → IP 阶段一）→ 分发（鉴权 → 幂等键 → 令牌桶 → 熔断 → 配额 → 占位 → 转发）→ 错误归一 → 请求日志。

## 形态与限制

- 当前部署为 **HTTP（Web 函数）** 形态：`server.ts` + `scf_bootstrap` 提供公网入口
  `https://<env>.service.tcloudbase.com/wechat`；事件入口 `main` 同时保留，`tcb fn invoke` 仍可用。
- 数据库访问统一经 `cloudbase/sdk`：`lib/repository.ts` 用 `CloudBaseApp`（凭据从 `lib/config.ts` 注入）
  + `DatabaseService` 执行集合读写，函数内不再直接引用 `@cloudbase/js-sdk`。
- 数据库凭据用服务端 API Key（`CLOUDBASE_APIKEY` → `accessKey`）：平台不向函数注入临时凭据，
  凭据必须显式提供，**与函数形态无关**；运维模式（`CLOUDBASE_OPS_MODE=1`）改用临时密钥 + sessionToken。
- 路由由首次部署的 `--httpFn --path /wechat` 自动创建，须为 `WEB_SCF + $LATEST + 路径透传`；
  类型创建后锁定，Event ↔ HTTP 只能删除重建。
- 配置项见 `cloudbase/.env.example`，必填项缺失时返回 `CONFIG_MISSING`，不会以默认值兜底。
