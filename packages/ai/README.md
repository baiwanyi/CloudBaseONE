# AI 封装包（`cloudbaseone/ai`）

在官方 `@cloudbase/js-sdk` 的 `app.ai()` 之上提供业务级封装：文本生成、结构化 JSON 生成、流式生成、统一超时、错误归一、主备模型回退与模型可用性预检。零第三方依赖，仅依赖官方 SDK 实例与管理面 API 包。

包内不读取 `process.env`、不访问数据库；官方 AI 实例与 TCB 管理面凭据由调用方注入。

## 接入方式

```ts
import { CloudBaseApp } from 'cloudbaseone/sdk'
import { createAiServiceFromOfficial, checkAiModelAvailability } from 'cloudbaseone/ai'

const app = CloudBaseApp.getInstance({ env, region, secretId, secretKey })
const ai = createAiServiceFromOfficial(app.raw.ai())

const { text, model, usage } = await ai.generateText({
    messages: [{ role: 'user', content: '用一句话解释分数加法' }],
    temperature: 0.3,
})
```

函数内按相对路径导入：`packages/ai/src`。

## 模型策略

- 官方调用形态：`app.raw.ai().createModel('cloudbase')` 取得 CloudBase 托管分组，具体模型 ID 放在 `generateText({ model, messages })` 的 `model` 字段。
- 默认策略 `DEFAULT_AI_MODEL_POLICY`：`provider: 'cloudbase'`，主模型 `hy4-flash`，备用模型 `deepseek-v4-flash`。
- 主备回退：仅 `retryable` 错误（超时、网络、限流、5xx、404 模型不可用、空响应）会切换下一个候选模型；权限与未知错误不回退，避免无效消耗 token。
- 单次调用可用 `options.model` 覆盖主模型，候选按 `[model, ...fallbacks]` 去重后依次尝试。

## API

| 方法 | 参数 | 返回 | 说明 |
|------|------|------|------|
| `createAiService({ ai, models?, timeoutMs? })` | `ai: AiRuntime`（官方 AI 实例结构兼容） | `AiService` | `timeoutMs` 默认 90000，可设 60000–120000 的整数 |
| `createAiServiceFromOfficial(ai, options?)` | 官方 `app.raw.ai()` 实例 | `AiService` | 同上传入官方实例，编译期校验端口兼容 |
| `generateText(input, options?)` | `{ messages, temperature?, topP? }`、`{ model?, timeoutMs? }` | `{ text, model, usage }` | 纯文本生成；`usage` 为 `{ prompt_tokens, completion_tokens, total_tokens }` |
| `generateJson<T>(input, options?)` | 同上，另 `maxJsonRetries?`（0–3，默认 1） | `{ text, model, usage, data, attempts }` | 前置系统提示要求仅输出 JSON；解析失败时附带上次输出追加修复对话重试；支持剥离 Markdown 代码围栏与截取结构片段；最终失败抛 `AI_INVALID_JSON`；`data` 的泛型 `T` 不做运行时校验（业务可用 zod 校验） |
| `streamText(input, options?)` | 同上（无 `maxJsonRetries`） | `{ model, textStream, usage }` | 启动阶段可重试错误回退备用模型；消费中的错误归一为 `AiServiceError` |
| `checkAiModelAvailability({ config, provider?, model? })` | `config: TcbApiConfig` | `{ provider, model, isAvailable, reason, enabledModels, isManaged }` | 经 `DescribeAIModels` 与 `DescribeManagedAIModelList` 判断环境是否启用目标模型；`reason` 为 `available` / `group-not-enabled` / `model-not-enabled` / `model-not-managed`；只读，任一请求失败直接抛错 |
| `enableAiModelGroup(config, groupName)` | `config: TcbApiConfig`, `groupName` | `Promise<void>` | 运维显式操作：调用 `UpdateAIModel` 将分组状态置为启用（Status=1）；业务请求链路不得自动调用 |
| `normalizeAiError(error, model)` | 任意错误 | `AiServiceError` | 错误归一：`AI_TIMEOUT` / `AI_NETWORK_ERROR` / `AI_UPSTREAM_ERROR` / `AI_RATE_LIMITED` / `AI_PERMISSION_DENIED` / `AI_INPUT_INVALID` / `AI_MODEL_UNAVAILABLE` / `AI_EMPTY_RESPONSE` / `AI_INVALID_JSON` |

超时通过官方 `generateText/streamText` 的 `{ timeout }` 选项透传给请求层；服务默认 90 秒，超时范围 60000–120000 毫秒。

## 预检与计费

- 命令行：`cbf ai check [--provider <name>] [--model <id>]`，需要 `.env` 中 `CLOUDBASE_ENV_ID`、`CLOUDBASE_SECRET_ID`、`CLOUDBASE_SECRET_KEY`（可选 `CLOUDBASE_REGION`、`CLOUDBASE_SECRET_TOKEN`）；模型不可用时退出码 4。
- 资源点/账单用量与 AI 成本预算使用 `packages/admin-api` 的 `createUsageService`（`cloudbaseone/admin-api`），返回环境套餐与资源点余量；本包不重复实现用量聚合。
- 上游 `DescribeEnvPostpayPackage` 预检未纳入本包（动作与参数未在本仓库或本地 CLI 中确认），留待真机核对后补充。

## 约束

- 参数校验先于创建请求与调用模型；`messages` 为空、角色非法、内容为空、非有限数值均抛 `AI_INPUT_INVALID`。
- 错误消息为中文固定文案，不回显上游原文；`cause` 仅保留在错误对象内供日志定位。
- 模型名属于配置常量，不接收用户输入直接拼装请求路径。
