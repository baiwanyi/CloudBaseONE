/**
 * AI 封装包出口：文本/JSON/流式生成、错误归一与模型可用性预检。
 * 复用约定：业务只从本文件导入；AI 运行时通过官方 app.raw.ai() 注入，管理面凭据经 TcbApiConfig 注入。
 * 关键约束：不读环境变量、不自动启用模型；超时与主备模型策略由服务选项显式配置（默认 cloudbase / hy4-flash）。
 */
export { AiServiceError, normalizeAiError, type AiErrorCategory, type AiServiceErrorInit } from './errors'
export {
    checkAiModelAvailability,
    enableAiModelGroup,
    type AiAvailabilityReason,
    type AiModelAvailability,
    type AiPreflightOptions,
} from './preflight'
export {
    createAiService,
    createAiServiceFromOfficial,
    DEFAULT_AI_MODEL_POLICY,
    DEFAULT_AI_TIMEOUT_MS,
    type AiCallOptions,
    type AiGenerationResult,
    type AiJsonOptions,
    type AiJsonResult,
    type AiService,
    type AiServiceOptions,
    type AiStreamResult,
    type AiTextInput,
} from './service'
export type {
    AiMessage,
    AiMessageRole,
    AiModelOutput,
    AiModelPolicy,
    AiModelRequest,
    AiModelStreamOutput,
    AiRuntime,
    AiTextModel,
    AiUsage,
} from './types'
