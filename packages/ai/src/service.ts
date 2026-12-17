/**
 * AI 服务封装：文本生成、JSON 自愈生成与流式生成，统一超时、错误归一与主备模型回退。
 * 复用约定：官方 app.raw.ai() 作为 AiRuntime 注入，经 createModel(provider) 与 generateText/streamText 调用；
 * 模型策略默认 CloudBase 托管分组 cloudbase（主 hy4-flash，备 deepseek-v4-flash）。
 * 关键约束：参数校验先于创建请求；仅可重试错误才切换备用模型，未知错误不重试；
 * JSON 生成解析失败时追加修复对话最多 maxJsonRetries 次，仍失败抛 AI_INVALID_JSON；
 * 流式调用只对启动阶段错误回退，消费中的错误归一为 AiServiceError；超时透传官方请求层并限制在 60–120 秒。
 */
import { AiServiceError, normalizeAiError } from './errors'
import type {
    AiMessage,
    AiModelPolicy,
    AiModelRequest,
    AiRuntime,
    AiUsage,
} from './types'
import type { AI } from '@cloudbase/js-sdk/ai'

export { AiServiceError } from './errors'
export type { AiModelPolicy, AiRuntime, AiUsage } from './types'

/** 默认模型策略：CloudBase 托管分组，主模型 hy4-flash，备用 deepseek-v4-flash */
export const DEFAULT_AI_MODEL_POLICY: AiModelPolicy = {
    provider: 'cloudbase',
    primary: 'hy4-flash',
    fallbacks: ['deepseek-v4-flash'],
}

/** 默认调用超时（毫秒） */
export const DEFAULT_AI_TIMEOUT_MS = 90_000
/** 允许的最小调用超时（毫秒） */
const MIN_AI_TIMEOUT_MS = 60_000
/** 允许的最大调用超时（毫秒） */
const MAX_AI_TIMEOUT_MS = 120_000
/** JSON 自愈默认重试次数 */
const DEFAULT_JSON_RETRIES = 1
/** JSON 自愈最大重试次数 */
const MAX_JSON_RETRIES = 3
/** JSON 输出系统提示：要求仅输出合法 JSON */
const JSON_SYSTEM_PROMPT = '请仅输出一个合法的 JSON 对象或数组，不要包含 Markdown 代码块、解释或其他文字。'
/** JSON 解析失败后的修复提示：附带上次输出重新生成 */
const JSON_REPAIR_PROMPT = '上一条输出不是合法 JSON（可能被截断或包含多余文字）。请仅输出完整的 JSON 对象或数组，不要包含 Markdown 代码块或解释。'

/** 文本生成入参 */
export interface AiTextInput {
    readonly messages: readonly AiMessage[]
    readonly temperature?: number
    readonly topP?: number
}

/** 单次调用选项 */
export interface AiCallOptions {
    /** 覆盖主模型：按 [model, ...fallbacks] 去重后依次尝试 */
    readonly model?: string
    /** 单次超时（毫秒），范围 60000–120000 */
    readonly timeoutMs?: number
}

/** JSON 生成选项 */
export interface AiJsonOptions extends AiCallOptions {
    /** 解析失败后的修复重试次数，范围 0–3，默认 1 */
    readonly maxJsonRetries?: number
}

/** 文本生成结果 */
export interface AiGenerationResult {
    readonly text: string
    /** 实际成功返回的模型 */
    readonly model: string
    readonly usage: AiUsage
}

/** JSON 生成结果：data 为解析后的 JSON，泛型 T 不做运行时校验 */
export interface AiJsonResult<T = unknown> extends AiGenerationResult {
    readonly data: T
    /** 实际生成次数（含首次与修复重试） */
    readonly attempts: number
}

/** 流式生成结果 */
export interface AiStreamResult {
    readonly model: string
    readonly textStream: AsyncIterable<string>
    readonly usage: Promise<AiUsage>
}

/** 服务创建选项 */
export interface AiServiceOptions {
    readonly ai: AiRuntime
    readonly models?: AiModelPolicy
    readonly timeoutMs?: number
}

/** AI 服务能力 */
export interface AiService {
    readonly generateText: (input: AiTextInput, options?: AiCallOptions) => Promise<AiGenerationResult>
    readonly generateJson: <T = unknown>(input: AiTextInput, options?: AiJsonOptions) => Promise<AiJsonResult<T>>
    readonly streamText: (input: AiTextInput, options?: AiCallOptions) => Promise<AiStreamResult>
}

/** 校验后的输入副本 */
interface ValidatedInput {
    readonly messages: AiMessage[]
    readonly temperature?: number
    readonly topP?: number
}

/** JSON 解析结果：判别联合区分合法与非法 */
type JsonParseResult =
    | { readonly isValid: true; readonly data: unknown }
    | { readonly isValid: false }

/** 构造入参类错误 */
function inputError(code: string, message: string): AiServiceError {
    return new AiServiceError({ code, message, category: 'input', retryable: false })
}

/** 校验并归一超时：缺省取默认值，非法范围抛入参错误 */
function resolveTimeout(value: number | undefined, defaultTimeoutMs: number): number {
    const timeout = value ?? defaultTimeoutMs
    if (!Number.isInteger(timeout) || timeout < MIN_AI_TIMEOUT_MS || timeout > MAX_AI_TIMEOUT_MS) {
        throw inputError('AI_INPUT_INVALID', `超时必须是 ${String(MIN_AI_TIMEOUT_MS)}–${String(MAX_AI_TIMEOUT_MS)} 毫秒的整数`)
    }
    return timeout
}

/** 校验模型策略：provider/primary 非空，fallbacks 每项非空 */
function normalizePolicy(policy: AiModelPolicy): AiModelPolicy {
    if (policy.provider.trim().length === 0) {
        throw inputError('AI_INPUT_INVALID', '模型 provider 不能为空')
    }
    if (policy.primary.trim().length === 0) {
        throw inputError('AI_INPUT_INVALID', '主模型不能为空')
    }
    const fallbacks = policy.fallbacks.map((item) => item.trim())
    if (fallbacks.some((item) => item.length === 0)) {
        throw inputError('AI_INPUT_INVALID', '备用模型名不能为空')
    }
    return { provider: policy.provider.trim(), primary: policy.primary.trim(), fallbacks }
}

/** 去重模型候选：空串剔除，保持首次出现顺序 */
function uniqueModels(models: readonly string[]): string[] {
    const result: string[] = []
    for (const model of models) {
        const trimmed = model.trim()
        if (trimmed.length > 0 && !result.includes(trimmed)) {
            result.push(trimmed)
        }
    }
    return result
}

/** 解析模型候选：单次覆盖模型时以覆盖模型优先，随后拼接备用模型 */
function resolveCandidates(policy: AiModelPolicy, overrideModel: string | undefined): [string, ...string[]] {
    const override = overrideModel === undefined ? null : overrideModel.trim()
    if (override !== null && override.length === 0) {
        throw inputError('AI_INPUT_INVALID', '指定模型不能为空')
    }
    const base = override === null ? [policy.primary, ...policy.fallbacks] : [override, ...policy.fallbacks]
    const candidates = uniqueModels(base)
    const [first, ...rest] = candidates
    if (first === undefined) {
        throw inputError('AI_INPUT_INVALID', '没有可用的 AI 模型')
    }
    return [first, ...rest]
}

/** 判断普通对象：排除 null 与数组 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 校验文本生成入参并返回浅拷贝副本，避免调用方后续修改影响本次请求 */
function validateInput(input: AiTextInput): ValidatedInput {
    const rawMessages: unknown = input.messages
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
        throw inputError('AI_INPUT_INVALID', 'messages 不能为空')
    }
    const messages: AiMessage[] = []
    for (const item of rawMessages as readonly unknown[]) {
        if (!isRecord(item)) {
            throw inputError('AI_INPUT_INVALID', '消息格式不合法')
        }
        const role = item['role']
        const content = item['content']
        if (typeof content !== 'string' || content.length === 0) {
            throw inputError('AI_INPUT_INVALID', '消息内容不能为空')
        }
        if (role === 'system') messages.push({ role: 'system', content })
        else if (role === 'user') messages.push({ role: 'user', content })
        else if (role === 'assistant') messages.push({ role: 'assistant', content })
        else throw inputError('AI_INPUT_INVALID', '消息角色不合法')
    }
    if (input.temperature !== undefined && (typeof input.temperature !== 'number' || !Number.isFinite(input.temperature))) {
        throw inputError('AI_INPUT_INVALID', 'temperature 必须是有限数字')
    }
    if (input.topP !== undefined && (typeof input.topP !== 'number' || !Number.isFinite(input.topP))) {
        throw inputError('AI_INPUT_INVALID', 'topP 必须是有限数字')
    }
    return {
        messages,
        ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
        ...(input.topP === undefined ? {} : { topP: input.topP }),
    }
}

/** 构造官方端口请求：字段名与官方口径一致（topP 映射为 top_p） */
function buildRequest(model: string, messages: readonly AiMessage[], input: ValidatedInput): AiModelRequest {
    return {
        model,
        messages: [...messages],
        ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
        ...(input.topP === undefined ? {} : { top_p: input.topP }),
    }
}

/** 读取非负整数 token 计数 */
function readTokenCount(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

/** 归一用量：缺失字段按 0 处理，便于业务记账与成本统计 */
function normalizeUsage(usage: AiUsage | null | undefined): AiUsage {
    if (usage === null || usage === undefined) {
        return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    }
    return {
        prompt_tokens: readTokenCount(usage.prompt_tokens),
        completion_tokens: readTokenCount(usage.completion_tokens),
        total_tokens: readTokenCount(usage.total_tokens),
    }
}

/** 去掉 Markdown 代码围栏：模型输出偶尔包裹 ```json 块 */
function stripCodeFence(text: string): string {
    const trimmed = text.trim()
    const matched = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed)
    return matched?.[1] ?? trimmed
}

/** 解析 JSON：先直接解析，失败后截取首个 { 或 [ 到最后一个 } 或 ] 的片段再尝试 */
function tryParseJson(text: string): JsonParseResult {
    const candidate = stripCodeFence(text)
    if (candidate.length === 0) return { isValid: false }
    try {
        const parsed = JSON.parse(candidate) as unknown
        return { isValid: true, data: parsed }
    } catch {
        // 直接解析失败：尝试从首个结构性字符截取
    }
    const objectStart = candidate.indexOf('{')
    const arrayStart = candidate.indexOf('[')
    let start = -1
    if (objectStart >= 0 && arrayStart >= 0) start = Math.min(objectStart, arrayStart)
    else if (objectStart >= 0) start = objectStart
    else if (arrayStart >= 0) start = arrayStart
    const end = Math.max(candidate.lastIndexOf('}'), candidate.lastIndexOf(']'))
    if (start < 0 || end <= start) return { isValid: false }
    try {
        const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown
        return { isValid: true, data: parsed }
    } catch {
        return { isValid: false }
    }
}

/** 构造 JSON 生成首轮消息：前置系统约束 */
function buildJsonMessages(input: ValidatedInput): AiMessage[] {
    return [{ role: 'system', content: JSON_SYSTEM_PROMPT }, ...input.messages]
}

/** 包装流式文本：消费过程中的错误统一归一为 AiServiceError */
async function* wrapTextStream(source: AsyncIterable<string>, model: string): AsyncGenerator<string, void, unknown> {
    try {
        for await (const chunk of source) {
            yield chunk
        }
    } catch (error) {
        throw normalizeAiError(error, model)
    }
}

/**
 * 创建 AI 服务。
 * @param options 官方 AI 端口、可选模型策略与默认超时
 * @returns 文本、JSON 与流式生成能力
 */
export function createAiService(options: AiServiceOptions): AiService {
    const runtime = options.ai
    if (typeof runtime.createModel !== 'function') {
        throw inputError('AI_INPUT_INVALID', 'AI 运行时缺少 createModel')
    }
    const policy = normalizePolicy(options.models ?? DEFAULT_AI_MODEL_POLICY)
    const defaultTimeoutMs = resolveTimeout(options.timeoutMs, DEFAULT_AI_TIMEOUT_MS)
    const textModel = runtime.createModel(policy.provider)

    /** 按候选模型顺序生成文本：可重试错误回退到下一个模型，非可重试错误立即抛出 */
    async function generateWithFallback(
        messages: readonly AiMessage[],
        input: ValidatedInput,
        candidates: readonly [string, ...string[]],
        timeoutMs: number,
    ): Promise<AiGenerationResult> {
        let lastError = new AiServiceError({
            code: 'AI_UPSTREAM_ERROR',
            message: 'AI 服务调用失败',
            category: 'upstream',
            retryable: false,
        })
        for (const model of candidates) {
            try {
                const output = await textModel.generateText(buildRequest(model, messages, input), { timeout: timeoutMs })
                if (output.error !== undefined && output.error !== null) {
                    throw normalizeAiError(output.error, model)
                }
                const text = typeof output.text === 'string' ? output.text : ''
                if (text.trim().length === 0) {
                    throw new AiServiceError({
                        code: 'AI_EMPTY_RESPONSE',
                        message: 'AI 返回了空内容',
                        category: 'upstream',
                        retryable: true,
                        model,
                    })
                }
                return { text, model, usage: normalizeUsage(output.usage) }
            } catch (error) {
                const normalized = normalizeAiError(error, model)
                if (!normalized.retryable) throw normalized
                lastError = normalized
            }
        }
        throw lastError
    }

    async function generateText(input: AiTextInput, options?: AiCallOptions): Promise<AiGenerationResult> {
        const validated = validateInput(input)
        const candidates = resolveCandidates(policy, options?.model)
        const timeoutMs = resolveTimeout(options?.timeoutMs, defaultTimeoutMs)
        return generateWithFallback(validated.messages, validated, candidates, timeoutMs)
    }

    async function generateJson<T = unknown>(input: AiTextInput, options?: AiJsonOptions): Promise<AiJsonResult<T>> {
        const validated = validateInput(input)
        const candidates = resolveCandidates(policy, options?.model)
        const timeoutMs = resolveTimeout(options?.timeoutMs, defaultTimeoutMs)
        const maxRetries = options?.maxJsonRetries ?? DEFAULT_JSON_RETRIES
        if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > MAX_JSON_RETRIES) {
            throw inputError('AI_INPUT_INVALID', `maxJsonRetries 必须是 0–${String(MAX_JSON_RETRIES)} 的整数`)
        }
        let messages = buildJsonMessages(validated)
        for (let attempt = 1; ; attempt += 1) {
            const result = await generateWithFallback(messages, validated, candidates, timeoutMs)
            const parsed = tryParseJson(result.text)
            if (parsed.isValid) {
                return { ...result, data: parsed.data as T, attempts: attempt }
            }
            if (attempt > maxRetries) {
                throw new AiServiceError({
                    code: 'AI_INVALID_JSON',
                    message: 'AI 返回内容不是合法 JSON',
                    category: 'invalid-json',
                    retryable: false,
                    model: result.model,
                })
            }
            messages = [
                ...messages,
                { role: 'assistant', content: result.text },
                { role: 'user', content: JSON_REPAIR_PROMPT },
            ]
        }
    }

    async function streamText(input: AiTextInput, options?: AiCallOptions): Promise<AiStreamResult> {
        const validated = validateInput(input)
        const candidates = resolveCandidates(policy, options?.model)
        const timeoutMs = resolveTimeout(options?.timeoutMs, defaultTimeoutMs)
        let lastError = new AiServiceError({
            code: 'AI_UPSTREAM_ERROR',
            message: 'AI 服务调用失败',
            category: 'upstream',
            retryable: false,
        })
        for (const model of candidates) {
            try {
                const output = await textModel.streamText(buildRequest(model, validated.messages, validated), { timeout: timeoutMs })
                if (output.error !== undefined && output.error !== null) {
                    throw normalizeAiError(output.error, model)
                }
                return {
                    model,
                    textStream: wrapTextStream(output.textStream, model),
                    usage: Promise.resolve(output.usage).then(normalizeUsage, (error: unknown): never => {
                        throw normalizeAiError(error, model)
                    }),
                }
            } catch (error) {
                const normalized = normalizeAiError(error, model)
                if (!normalized.retryable) throw normalized
                lastError = normalized
            }
        }
        throw lastError
    }

    return { generateText, generateJson, streamText }
}

/**
 * 使用官方 AI 实例创建服务：参数类型在编译期校验官方 AI 与 AiRuntime 端口兼容。
 * @param ai 官方 `app.raw.ai()` 返回的实例
 * @param options 可选模型策略与默认超时
 */
export function createAiServiceFromOfficial(ai: AI, options: Omit<AiServiceOptions, 'ai'> = {}): AiService {
    return createAiService({ ai, ...options })
}
