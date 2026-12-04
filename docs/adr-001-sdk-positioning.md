# ADR-001：`sdk/` 定位为消费端完整 CloudBase SDK 封装

- 状态：Superseded（2026-12-04，由 `docs/adr-002-sdk-thin-wrapper.md` 取代）
- 取代：`docs/framework-refactor-plan.md` 决策 5「拆为可选包，只保留在用能力」
- 相关：`sdk/`、`package.json#exports`、`.env.example`

## 背景

`sdk/` 现有 40 个 TypeScript 文件，按 `core/`（实例、错误、重试、安全、动态调用）、`modules/`（auth / database / functions / storage / ai / model / cloudrun）、`modules/pg/`（Node 专用 PostgreSQL 直连）分层。当前生产侧只有 `cloudfunctions/cloudbase/lib/store.ts` 与 `scripts/ops/backfill-device-actions.ts` 使用 `CloudBaseApp` + `DatabaseService`，其余能力模块无消费者、无测试，`sdk/index.ts` 头部据此自述「未接线、不要按在用代码对待」。

原架构决策建议只保留 `core/` + `database/`，删除其余模块。该决策基于「内部共享层」定位。

## 决策

`sdk/` 定位为**面向消费端的完整 `@cloudbase/js-sdk` 封装包**，不是云函数内部共享层：

1. **保留全部能力模块**，不再以「当前无消费者」为删除依据；每个模块补齐契约级单测与使用文档。
2. **双入口**：根入口 `sdk/index.ts` 聚合浏览器安全能力；`sdk/modules/pg/index.ts` 作为 Node 专用独立入口，不进入主 barrel，避免浏览器侧拉入 `pg` 驱动。
3. **对外出口**：根 `package.json#exports` 暴露 `./sdk` 与 `./sdk/pg`，指向 TypeScript 源码，消费端按自身构建链转译。
4. **目录归属**：`sdk/` 保持仓库根目录独立位置，不并入 `packages/`。`packages/*` 是内部实现包（runtime / device-auth / cli），`sdk/` 是对外产品，两者发布语义不同。
5. **统一错误口径**：所有模块对外抛 `CloudBaseSdkError`，消除裸 `throw new Error`（如 `model.ts`）。

## 理由

- 消费端需要覆盖认证、数据库、云函数、存储、AI、模型、云托管的完整能力，只保留 core + database 无法满足。
- 现有模块已经按统一契约实现（错误归一、响应解包、安全校验、URL 白名单），缺口在验证与文档，而非实现本身。
- 双入口设计已由代码固化（主 barrel 刻意排除 pg），本决策只是将其上升为对外契约。

## 后果

- 需要维护 6 个此前无测试的能力模块的契约级单测，并扩展 `@cloudbase/js-sdk` 测试桩。
- `sdk/**` 需纳入覆盖率门禁；单测 alias 的桩要从「只提供类型形状」扩展为「可编程行为桩」。
- 原「未接线、不要按在用代码对待」的头部注释需更新为新的定位说明。
- 不连真实云环境做验证；真实调用由消费端各自的集成测试负责。

## 翻盘条件

出现以下任一情况时重新评估：

1. `@cloudbase/js-sdk` 官方 v3 已提供等价封装，且消费端可直接采用官方 API；
2. 连续两个季度没有任何消费端使用主入口（仅用 `./sdk/pg` 不算）；
3. 维护成本超过重新接线成本，且团队明确接受能力收缩。
