# 云函数运行时包（`@cbf/runtime` 前身）

把 HTTP 事件归一、统一响应出口、守卫链、安全原语、实例缓存，以及六字段包络、错误归一、结构化日志、
契约版本集中为一个**零第三方依赖的源码包**，构建时由 esbuild 内联进各云函数。

## 目录

```
packages/runtime/
├── src/middleware/     # HTTP 传输能力（app-factory / http / security / cache）
├── src/shared/         # 跨函数契约（envelope / error-normalizer / request-log / contract / env-probe）
└── src/core/           # 编排层（router / pipeline / define-function）
```

## 边界（由 `check:standards` 与 ESLint 共同保证）

- 不读取 `process.env`：配置一律由调用方注入。
- 不引用 `cloudfunctions/` 与任何业务模块；`shared` 不反向依赖 `middleware`。
- 只导出纯函数与类型，模块顶层不产生副作用（不连库、不起服务、不读文件）。

## 接入

当前以相对路径引用，阶段 2 起替换为包名 `@cbf/runtime`：

```ts
import { createHttpFunction } from '../../packages/runtime/src/middleware'
import { okEnvelope } from '../../packages/runtime/src/shared/envelope'
```

接入方式、可选能力与选项见 [`src/middleware/README.md`](./src/middleware/README.md)。
框架化的完整目标、阶段计划与决策点见 [`../../docs/framework-refactor-plan.md`](../../docs/framework-refactor-plan.md)。
