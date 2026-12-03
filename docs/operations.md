# 运维、门禁与测试

本文覆盖管理端脚本、CI 门禁、测试分层与已知限制。

## 脚本目录结构

`scripts/` 按用途分组，`package.json` 的 scripts 已指向对应路径：

| 子目录 | 用途 | 入口 |
|---|---|---|
| `build/` | `.env` 准备、esbuild 打包、产物自检；内部模块在 `build/lib/` | `run prepare:env` / `run build` / `run verify:bundle` |
| `deploy/` | 逐函数部署，复用 build 的产物自检 | `run deploy` |
| `gate/` | 规范自检与覆盖率合并 | `run check:standards` / `run test:coverage` |
| `template/` | 模板注册表校验与脚手架 | `run template` |
| `ops/` | 人工运维脚本，tsx 直连数据库 | `tsx scripts/ops/<name>.ts` |

## 管理端脚本

脚本以服务端密据直连数据库，只在运维本机运行。运行前需设置：

```bash
export CLOUDBASE_ENV_ID=<envId>
export CLOUDBASE_MASTER_KEY=<base64>
export CLOUDBASE_OPS_MODE=1
export TENCENTCLOUD_SECRETID=<secretId>
export TENCENTCLOUD_SECRETKEY=<secretKey>
```

| 脚本 | 用途 |
|------|------|
| `scripts/ops/encrypt-secret.ts` | 输出 `v1:iv:tag:data` 密文 |
| `scripts/ops/init-data.ts` | 写入应急 / 脚本用客户端与公众号账号 |
| `scripts/ops/issue-pairing-code.ts` | 生成一次性配对码（只显示一次） |
| `scripts/ops/revoke-device.ts` | 停用设备并吊销其全部会话 |
| `scripts/ops/resolve-idempotency.ts` | 人工核对后处置超时的幂等占位 |

每次运行都会向 `cb_wechat_request_logs` 写一条 `eventType: 'audit'` 记录。

## 门禁

门禁当前只在本地执行（仓库尚未接入 CI，下列命令需人工依次运行）：

```bash
pnpm --dir cloudbase run check:standards   # 规范自检：9 项规则（见下）
pnpm --dir cloudbase run typecheck
pnpm --dir cloudbase run lint
pnpm --dir cloudbase run test
pnpm --dir cloudbase run build
node cloudbase/scripts/build/verify-bundle.mjs --allow-empty-env-id
```

`cloudbase/**` 或 `__tests__/cloudbase/**` 有变更时须依次执行上述步骤，只做只读校验、不做部署；接入 CI 后
应把同一命令序列搬进流水线，避免清理与重构缺少自动拦截。目录约定、命名、契约与新增步骤见
[`architecture.md`](./architecture.md)。

`check:standards` 共 9 项规则：目录结构、配置收口、包络构造、共享层边界、模板规范、目录命名、
函数间隔离、清单有效性、模板注册表。其中「清单有效性」要求 `package.json` 可被严格 `JSON.parse`
（**不得带 UTF-8 BOM**）、非模板目录的 `name` 与目录名一致、`main` 若声明必须指向真实存在的文件——
BOM 会让解析直接抛错，死链则说明沿用了旧产物布局。

「`process.env` 只能出现在 `lib/config.ts`」另由 ESLint 的 `no-restricted-syntax` 在编辑器与 CI 双重拦截
（`cloudfunctions/**` 与 `packages/runtime/src/middleware/**` 生效；`sdk/` 的 `NODE_ENV` 判定与 `scripts/` 运维脚本为既定例外）。

## 测试

- **单元测试**：`pnpm --dir cloudbase run test`。不连库、不加载真实 SDK（`vitest.config.mts` 把
  `@cloudbase/js-sdk` alias 到 `__tests__/cloudbase/stubs/js-sdk.ts` 的桩）。SDK 的 Node 入口会拉起
  tus / proper-lockfile / graceful-fs 依赖链，在测试进程内加载会与运行时冲突。
- **集成测试**：先设 `CLOUDBASE_TEST_ENV_ID` 指向**独立测试环境**，再
  `pnpm --dir cloudbase run test:integration`。未设置该变量时全部用例跳过，避免误连生产库。
  本地 mock 上游由 `__tests__/cloudbase/integration/mock-wechat.ts` 提供，可编排错误码、延迟、读超时、二进制与非 JSON。
- **只能人工确认的项**：出口 IP 连续 24 小时无 `40164`、二维码与素材图片渲染、57 个动作的实际表现、
  续期是否无感、网关能力四项实测、设备绑定 UI 的交互——按项目约定由用户手工验证，不通过截图代验。

### 覆盖率门禁

`pnpm run test:coverage` 依次运行 unit（`vitest.config.mts` + `--coverage`，SDK 桩）与
integration（`vitest.integration.config.mts` + `--coverage`，真实 SDK）两份 v8 覆盖率，再由
`scripts/gate/merge-coverage.mjs` 按键合并后统一判定：行 ≥68%、分支 ≥58%、`index.ts` 分支 ≥27%。

这组阈值基于 2026-11-30 实测（总计 70.45% / 60.26% / 29.22%）设定，略低于实测值以留出波动余量，
用于回归约束；安全清单 13.4 的原始目标（85% / 75% / 100%）仍作为长期提升方向，当前测试结构不可达，
不设为此刻的失败门禁。集成部分需 `CLOUDBASE_TEST_ENV_ID` 与管理员凭据；未配置时脚本会在合并阶段失败，属预期。

## 已知限制

- 超过 4 MiB 的素材本期不交付，超限直接返回 413 并提示压缩（云存储直传通道待单独立项）。
- 若公众号另有第三方工具刷新 Token，云端持有的值仍会被顶掉，平台只能检测并告警。
- 限流与 IP 计数为实例级，多实例时阈值按实例数放大；熔断状态落库，不受此影响。
- 数据库不可用时会启用 60 秒只读缓存兜底：只读请求可继续，写请求一律拒绝，期间无法确认会话是否刚被吊销。
- 平台**不向函数注入临时凭据**（Event 与 Web 形态均如此，实测 `TENCENTCLOUD_SECRETID/SECRETKEY/SESSIONTOKEN`
  均不存在）；数据库访问必须依赖服务端 API Key（`CLOUDBASE_APIKEY`），该密钥需人工创建与定期轮换。
- 函数类型创建后锁定，Event ↔ HTTP 只能删除重建；首次由 `--httpFn` 建出的路由可能被建成 `SCF` 类型，
  部署脚本在每次部署后自动校验 Web 路由为 `WEB_SCF + enablePathTransmission` 且上游指向同名函数，
  缺失自动补建、类型漂移自动校正，无需手工 `routes edit`（版本接受 `$LATEST` 或平台默认）。
