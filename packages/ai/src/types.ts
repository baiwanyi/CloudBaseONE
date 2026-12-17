/**
 * AI 封装层公共契约：官方 AI 运行时最小端口、消息/请求/结果形状与模型策略。
 * 复用约定：端口形状与 @cloudbase/js-sdk 的 app.ai()/ReactModel 文本能力结构兼容，
 * 测试可注入桩模型；本层不读环境变量、不访问数据库，官方实例与配置由调用方注入。
 * 关键约束：usage 沿用官方 snake_case 字段（prompt_tokens / completion_tokens / total_tokens）；
 * 业务只消费收窄后的文本、用量与错误，不直接接触官方原始响应对象。
 */

/** 消息角色：封装层只使用系统、用户与助手三类纯文本消息 */
export type AiMessageRole = 'system' | 'user' | 'assistant'

/** 纯文本对话消息：判别联合，结构上与官方 ChatModelMessage 的纯文本子集一致 */
export type AiMessage =
    | { readonly role: 'system'; readonly content: string }
    | { readonly role: 'user'; readonly content: string }
    | { readonly role: 'assistant'; readonly content: string }

/** 端口请求形状：与官方 ReactModelInput 的文本子集兼容（字段名与官方保持一致） */
export interface AiModelRequest {
    readonly model: string
    readonly messages: AiMessage[]
    readonly temperature?: number
    readonly top_p?: number
}

/** 官方返回用量（字段名保持官方 snake_case） */
export interface AiUsage {
    readonly prompt_tokens: number
    readonly completion_tokens: number
    readonly total_tokens: number
}

/** 端口生成结果：只暴露文本、用量与可选错误 */
export interface AiModelOutput {
    readonly text: string
    readonly usage?: AiUsage | null
    readonly error?: unknown
}

/** 端口流式结果：只暴露文本流、用量与可选错误 */
export interface AiModelStreamOutput {
    readonly textStream: AsyncIterable<string>
    readonly usage: Promise<AiUsage>
    readonly error?: unknown
}

/** 官方 AI 实例的最小端口：按 provider 分组创建文本模型并生成/流式输出 */
export interface AiRuntime {
    readonly createModel: (provider: string, options?: { readonly defaultModelSubUrl?: string }) => AiTextModel
}

/** 官方文本模型（ReactModel）的最小端口 */
export interface AiTextModel {
    readonly generateText: (input: AiModelRequest, options?: { readonly timeout?: number }) => Promise<AiModelOutput>
    readonly streamText: (input: AiModelRequest, options?: { readonly timeout?: number }) => Promise<AiModelStreamOutput>
}

/** 模型策略：provider 分组与主备模型列表（按顺序尝试，仅可重试错误才回退） */
export interface AiModelPolicy {
    readonly provider: string
    readonly primary: string
    readonly fallbacks: readonly string[]
}
