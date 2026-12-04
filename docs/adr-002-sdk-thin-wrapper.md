# ADR-002：`sdk/` 收敛为薄封装

- 状态：Accepted（2026-12-04）
- 取代：`docs/adr-001-sdk-positioning.md`「完整 CloudBase SDK 封装」
- 相关：`sdk/`、`package.json#exports`、`docs/framework-refactor-plan.md` 决策 5

## 背景

ADR-001 决定把 `sdk/` 建设为消费端完整封装，随后补齐了 6 个能力模块的契约级测试与文档。核对 `@cloudbase/js-sdk@3.11.2` 的类型定义后发现，官方 v3 已内建封装层一半以上的卖点：

- `Result<T,E>` 判别联合与 `SafeResult<T>`（`types/result.d.ts:25-48`）
- 统一错误契约 `ICloudbaseError` 与隐藏标记守卫（`types/error.d.ts:12-31`）
- `throw` 开关统一控制抛错与结构返回（`types/index.d.ts:73`）
- auth 全套方法（`auth/dist/index.d.ts:101-121`）、storage 经典 API 与 Bucket API（`types/index.d.ts:186-199`、`storage-file-api-neo.d.ts:13-40`）、`callFunction` / `apis`、`app.models` / `app.ai` / `callContainer`

同时，封装层已出现字段漂移：`sdk/modules/auth/client.ts:227-230` 的 `setSession` 要求 camelCase 的 `accessToken` / `refreshToken`，而官方 `Session` 是 `access_token` / `refresh_token`（`auth/dist/type.d.ts:48-54`）。手写 DTO 的维护成本与漂移风险已经兑现。

## 决策

`sdk/` 收敛为**薄封装**：只保留官方没有、且框架确实需要的能力。

### 保留

1. `core/app.ts` — `CloudBaseApp`：实例池与 LRU、脱敏配置快照、凭证仅内存存储；官方 `cloudbase.init` 无这些能力。
2. `core/security.ts` — URL 白名单（SSRF 防护）、请求头与密钥脱敏；官方 types 无对应能力。
3. `core/retry.ts` — 指数退避重试；官方无 retry 能力。
4. `modules/database/` — `DatabaseService`：参数校验、结果收窄、读重试；生产侧唯一在用（`store.ts`、`backfill-device-actions.ts`）。
5. `modules/pg/` — Node 专用 PostgreSQL 直连；官方无 pg client，已有 25 项测试，双入口隔离正确。
6. `core/guards.ts` — 未知值安全收窄；底层返回跨版本时仍有防御价值。

### 收敛为薄适配函数

7. `modules/auth/` — 删除 `AuthClient` / `AuthAdmin`，保留 `adaptSession()` 做官方 snake_case 会话字段到框架 camelCase 的转换。
8. `modules/storage/` — 删除 `StorageService`，保留 `validateUploadPolicy()` 做 MIME / 扩展名 / 大小 / 签名有效期白名单校验；上传下载直接调官方 API。
9. `modules/functions.ts` — 删除 `FunctionService`，保留 `sanitizeFunctionOptions()`（防 `callback` 等本地选项透传）与 `validateConnectorMethod()`（方法白名单）。

### 删除

10. `modules/ai.ts`、`modules/model.ts`、`modules/cloudrun.ts`：官方已完整覆盖，且无生产消费者、无真实环境验证；`model.ts:38,42` 还抛裸 `Error` 违反统一错误口径，`cloudrun.ts:83-86` 是固定抛错占位。
11. `sdk/types.ts` 中重复官方的 DTO：改为 re-export 官方类型，只保留框架自定义契约。

### 保持不变

- 双入口：`./sdk`（浏览器安全）与 `./sdk/pg`（Node 专用），`pg` 不进主 barrel。
- 目录归属：`sdk/` 保持仓库根目录独立位置，不并入 `packages/`。
- 统一错误口径：保留模块对外抛 `CloudBaseSdkError`。

## 理由

- 官方 v3 已把响应形状、错误契约、全能力 API 做完，重写一遍只产生维护面与漂移风险。
- 框架的真实需求集中在五点：实例管理、安全校验、重试、数据库参数校验、pg 隔离。
- 收敛后源码从 40 个文件降至约 20 个，官方升级时的核对面从全量缩到 3 个薄适配点。

## 后果

- 消费端原来通过 `AuthClient` / `StorageService` / `FunctionService` 调用的代码需改为官方 API；薄适配函数按需单独调用。
- `sdk/README.md` 需改写为「保留能力 + 官方 API 直用示例」。
- `sdk-modules.test.ts` 中被删模块的用例移除，补充薄适配函数测试。
- 覆盖率门禁继续包含 `sdk/**`；删除模块后 SDK 分层覆盖率会上升。

## 翻盘条件

出现以下任一情况时重新评估：

1. 消费端明确要求统一的服务门面，且愿意承担字段漂移风险；
2. 官方 SDK 移除或破坏性变更了某能力，需要框架层重新封装；
3. 薄适配函数不足以覆盖跨版本差异，出现两处以上消费端各自写适配代码。
