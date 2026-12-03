# 微信公众号 API 云开发服务器（cloudbase）

把 VSCode 插件对微信开放平台的直连改为「云端统一中转」：固定出口 IP、access_token 云端唯一持有、
AppSecret 只存云端密文。对外形态是 **12 个平台端点 + 57 个业务动作**，业务动作通过 `/v1/invoke` 单入口复用。

本目录是**独立 Node 包**，不纳入根 `pnpm-workspace.yaml`，云函数依赖不会污染插件依赖树。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/architecture.md](./docs/architecture.md) | 目录结构、分层边界、云函数规范、命名与契约、新增函数 checklist、模板管理 |
| [docs/getting-started.md](./docs/getting-started.md) | 前置条件、安装与构建、构建产物压缩、`.env` 自动初始化、依赖承载方式 |
| [docs/database.md](./docs/database.md) | 文档数据库 pgdoc：初始化、CRUD、操作符、分页、易错点与项目实测约定 |
| [docs/PostgreSQL.md](./docs/PostgreSQL.md) | 独立 PostgreSQL SDK（当前未接入业务，预留运维场景）：连接池、参数化查询、事务、错误码与生命周期 |
| [docs/deployment.md](./docs/deployment.md) | 批量部署、出口 IP、集合与索引、环境变量、函数配置、运行形态、网关路由 |
| [docs/middleware-security.md](./docs/middleware-security.md) | 中间件安全设计：分层边界、已落地项、待补强项、不下沉清单 |
| [docs/operations.md](./docs/operations.md) | 管理端脚本、门禁与 CI、测试与覆盖率门禁、已知限制 |
| [docs/framework-refactor-plan.md](./docs/framework-refactor-plan.md) | 框架化重构方案：现状分析与耦合点、开源对标、能力边界、功能清单、安全与性能要求、复用方式、落地计划、5 个决策点、工程化配套（多环境/CI/版本发布与回退/度量/测试金字塔/脚本与命令规范）、技术债清理与交付验收清单 |

模块级说明：

- [middleware/README.md](./middleware/README.md) — 共享 HTTP 中间件的接入方式与选项
- [skills/cloudfunctions/SKILL.md](./skills/cloudfunctions/SKILL.md) — 云函数模板规范与调用示例
- [cloudfunctions/wechat/README.md](./cloudfunctions/wechat/README.md) — 业务函数的接口、配置与限制
- [cloudfunctions/health/README.md](./cloudfunctions/health/README.md) — 健康检查接口

## 快速开始

```bash
pnpm --dir cloudbase install
pnpm --dir cloudbase run build
pnpm --dir cloudbase run test
node cloudbase/scripts/build/verify-bundle.mjs --allow-empty-env-id
```

完整命令、门禁链路与部署流程分别见 [docs/getting-started.md](./docs/getting-started.md)、
[docs/operations.md](./docs/operations.md)、[docs/deployment.md](./docs/deployment.md)。

## 关键约束

- **分层**：`packages/runtime/src/middleware/` 只做 HTTP 传输，`packages/runtime/src/shared/` 只做跨函数契约，业务规则与配置解析留在
  `cloudfunctions/<函数名>/lib/`；`packages/runtime/src/middleware` 与 `packages/runtime/src/shared` 不得反向 import 函数，函数之间不得相互引用。
- **配置收口**：`process.env` 只能在 `cloudfunctions/<函数名>/lib/config.ts` 读取；必填项缺失返回
  `CONFIG_MISSING`，不以默认值兜底。
- **响应包络**：一律六字段 `ok / requestId / action / data / error / meta`，经 `packages/runtime/src/shared/envelope` 构造，
  禁止手写响应对象。
- **错误归一**：解析层 `HttpInputError`、业务层自有错误类型、未识别异常统一 `INTERNAL_ERROR`；
  文案中文，不返回堆栈、上游英文 `errmsg`、密钥或环境 ID。
- **日志**：`requestId` 贯穿响应、日志与落库；禁止写入请求体、请求头、令牌、AppSecret、环境变量取值。
- **安全**：6 项默认安全响应头 + 精确来源 CORS 白名单；任何配置下不出现
  `Access-Control-Allow-Origin: *`。

细节见 [docs/architecture.md](./docs/architecture.md) 与 [docs/middleware-security.md](./docs/middleware-security.md)。

## 目录结构（简）

```
cloudbase/
├── cloudfunctions/        # wechat / cloudbase / health；每个目录五件套（含 function.config.ts，声明部署参数与 envKeys）
├── packages/runtime/src/  # 可复用运行时包（构建时内联进各函数）
│   ├── core/              #   编排层：路由表、中间件管道、defineFunction
│   ├── middleware/        #   共享 HTTP 中间件：事件归一、响应出口、守卫链、安全原语、缓存
│   └── shared/            #   六字段包络、错误归一、结构化日志、契约版本、通用环境探针
├── packages/wechat-auth/  # 微信公众号业务共享包：设备鉴权域 + 动作数量快照
├── packages/cli/          # 云函数命令行（cbf）：build / verify / check / deploy / function
├── skills/cloudfunctions/ # 云函数模板技能：SKILL.md + templates/
├── sdk/                   # CloudBase SDK 封装（生产仅用 core + database，其余为未接线预留）
├── scripts/               # 脚本按功能分组：
│   ├── build/             #   .env 准备、esbuild 打包、产物自检（内部模块在 build/lib/）
│   ├── deploy/            #   逐函数部署（复用 build 的产物自检）
│   ├── gate/              #   规范自检与覆盖率合并
│   ├── template/          #   云函数模板注册与脚手架
│   └── ops/               #   人工运维脚本（tsx 直连数据库）
├── docs/                  # 专题文档（架构、构建、数据库、部署、安全、运维）
└── dist/                  # 构建产物，不入版本库

__tests__/cloudbase/       # 云函数测试（仓库根目录下）
├── unit/                  # 不连库、不加载真实 SDK
├── integration/           # 连测试 envId + 本地 mock 上游
└── stubs/                 # 单元测试用的 SDK 桩
```

完整目录树、三层边界与新增函数步骤见 [docs/architecture.md](./docs/architecture.md)。
