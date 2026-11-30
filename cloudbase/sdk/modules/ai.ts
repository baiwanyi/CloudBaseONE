/**
 * CloudBase AI 服务：聊天模型（generateText/streamText）、函数工具注册与智能体会话。
 * 复用约定：底层 ai 实例由 CloudBaseApp 提供，所有调用经 withRetry 包装并解包 error 字段。
 * 关键约束：createModel 接收模型组名而非厂商模型 ID；流式用法须由调用方消费流。
 */
import type { CloudBaseApp } from '../core'
import type {
    BotMessageResult,
    ChatModelMessage,
    DataChunk,
    FunctionTool,
    GenerateTextInput,
    GenerateTextResult,
    StreamTextResult,
    TokenUsage,
} from '../types'
import { CloudBaseSdkError, isFunction, isRecord, toRecord, withRetry } from '../core'

/** 底层 AI 实例（经守卫收窄为记录后动态调用，兼容 SDK 的函数/对象两种形态） */
type SdkChatModel = Record<string, unknown>

/** 获取 AI 实例：SDK 的 ai 可能是工厂函数或实例对象 */
function resolveAi(app: CloudBaseApp): Record<string, unknown> {
    const ai: unknown = Reflect.get(app.raw, 'ai')
    if (isFunction(ai)) {
        return toRecord(ai())
    }
    return toRecord(ai)
}

/** 解包 AI 响应中的 error 字段 */
function checkError(response: unknown): void {
    if (isRecord(response) && isRecord(response['error'])) {
        throw CloudBaseSdkError.from(response['error'])
    }
}

/** 将官方 snake_case usage 映射为内部驼峰用量 */
function toUsage(raw: unknown): TokenUsage {
    if (!isRecord(raw)) return { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    const prompt = raw['prompt_tokens']
    const completion = raw['completion_tokens']
    const total = raw['total_tokens']
    return {
        promptTokens: typeof prompt === 'number' ? prompt : 0,
        completionTokens: typeof completion === 'number' ? completion : 0,
        totalTokens: typeof total === 'number' ? total : 0,
    }
}

/** 将未知值收窄为指定类型的流 */
function readStream<T>(value: unknown): ReadableStream<T> {
    if (!(value instanceof ReadableStream)) {
        throw new CloudBaseSdkError('AI_STREAM_ERROR', 'ai', '数据流无效')
    }
    return value as ReadableStream<T>
}

/** 将未知值收窄为聊天消息列表 */
function toMessages(value: unknown, fallback: ChatModelMessage[]): ChatModelMessage[] {
    if (!Array.isArray(value)) return fallback
    const result: ChatModelMessage[] = []
    for (const item of value) {
        if (!isRecord(item)) continue
        const role = item['role']
        const content = item['content']
        if (typeof content !== 'string' || typeof role !== 'string') continue
        const normalizedRole = toRole(role)
        if (normalizedRole) result.push({ role: normalizedRole, content })
    }
    return result
}

/** 将字符串收窄为合法消息角色 */
function toRole(value: string): ChatModelMessage['role'] | null {
    if (value === 'user' || value === 'assistant' || value === 'system' || value === 'tool') return value
    return null
}

/** 聊天模型门面：文本生成与流式生成 */
export class ChatModel {
    private readonly model: SdkChatModel

    constructor(model: SdkChatModel) {
        this.model = model
    }

    /**
     * 同步生成完整文本。
     * @param input 模型名、消息列表与可选采样参数
     * @returns 文本、消息历史与 token 用量
     */
    async generateText(input: GenerateTextInput): Promise<GenerateTextResult> {
        const generate = this.model['generateText']
        if (!isFunction(generate)) {
            throw new CloudBaseSdkError('AI_GENERATE_UNAVAILABLE', 'ai', '当前模型不支持 generateText')
        }
        const response: unknown = await withRetry(() =>
            Promise.resolve(generate({
                model: input.model,
                messages: input.messages,
                ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
                ...(input.topP !== undefined ? { topP: input.topP } : {}),
                ...(input.tools ? { tools: input.tools } : {}),
                ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
            })),
        )
        checkError(response)
        if (!isRecord(response)) {
            throw new CloudBaseSdkError('AI_GENERATE_ERROR', 'ai', '模型返回结构无效')
        }
        return {
            text: typeof response['text'] === 'string' ? response['text'] : '',
            messages: toMessages(response['messages'], input.messages),
            usage: toUsage(response['usage']),
            rawResponses: Array.isArray(response['rawResponses']) ? response['rawResponses'] : [],
        }
    }

    /**
     * 流式生成文本。
     * @param input 生成参数（同 generateText）
     * @returns 文本流、数据流与异步用量/消息
     */
    streamText(input: GenerateTextInput): Promise<StreamTextResult> {
        // 用 Promise 包裹同步调用：底层同步抛错时同样以 reject 形式返回，与 generateText 一致
        return Promise.resolve().then((): StreamTextResult => {
            const stream = this.model['streamText']
            if (!isFunction(stream)) {
                throw new CloudBaseSdkError('AI_STREAM_UNAVAILABLE', 'ai', '当前模型不支持 streamText')
            }
            const result: unknown = stream({
                model: input.model,
                messages: input.messages,
                ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
                ...(input.topP !== undefined ? { topP: input.topP } : {}),
                ...(input.tools ? { tools: input.tools } : {}),
                ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
            })
            if (!isRecord(result)) {
                throw new CloudBaseSdkError('AI_STREAM_ERROR', 'ai', '流式生成返回结构无效')
            }
            const textStream = result['textStream']
            const messages = result['messages']
            const usage = result['usage']
            if (!(textStream instanceof ReadableStream) || !(messages instanceof Promise)) {
                throw new CloudBaseSdkError('AI_STREAM_ERROR', 'ai', '流式生成缺少文本流或消息承诺')
            }
            return {
                textStream: readStream<string>(textStream),
                dataStream: readStream<DataChunk>(result['dataStream']),
                messages: messages.then((value) => toMessages(value, input.messages)),
                usage: usage instanceof Promise ? usage.then(toUsage) : Promise.resolve(toUsage(usage)),
            }
        })
    }
}

/** 智能体服务门面：会话、消息与语音能力 */
export class BotService {
    private readonly bot: unknown

    constructor(bot: unknown) {
        this.bot = bot
    }

    /** 调用 bot 方法并解包 */
    private async invoke<T>(method: string, ...args: unknown[]): Promise<T> {
        const fn = isRecord(this.bot) ? this.bot[method] : undefined
        if (!isFunction(fn)) {
            throw new CloudBaseSdkError(`BOT_METHOD_NOT_SUPPORTED:${method}`, 'ai', `当前 SDK 不支持 bot.${method}`)
        }
        const response: unknown = await withRetry(() => Promise.resolve(fn(...args)))
        checkError(response)
        return response as T
    }

    /** 向会话发送消息 */
    async sendMessage(botId: string, content: string, conversationId?: string): Promise<BotMessageResult> {
        return this.invoke<BotMessageResult>('sendMessage', {
            botId,
            content,
            ...(conversationId ? { conversationId } : {}),
        })
    }

    /** 获取会话消息记录 */
    async getChatRecords(botId: string, conversationId: string): Promise<unknown> {
        return this.invoke<unknown>('getChatRecords', { botId, conversationId })
    }

    /** 创建会话 */
    async createConversation(botId: string, name?: string): Promise<unknown> {
        return this.invoke<unknown>('createConversation', { botId, ...(name ? { name } : {}) })
    }

    /** 删除会话 */
    async deleteConversation(botId: string, conversationId: string): Promise<void> {
        await this.invoke<unknown>('deleteConversation', { botId, conversationId })
    }

    /** 语音转文字 */
    async speechToText(fileId: string): Promise<string> {
        const result: unknown = await this.invoke<unknown>('speechToText', { fileId })
        if (isRecord(result) && typeof result['text'] === 'string') return result['text']
        return ''
    }

    /** 文字转语音 */
    async textToSpeech(botId: string, text: string): Promise<string> {
        const result: unknown = await this.invoke<unknown>('textToSpeech', { botId, text })
        if (isRecord(result) && typeof result['taskId'] === 'string') return result['taskId']
        return ''
    }
}

/** AI 服务门面 */
export class AIService {
    private readonly app: CloudBaseApp

    constructor(app: CloudBaseApp) {
        this.app = app
    }

    /**
     * 创建聊天模型。
     * @param groupName 模型组名（如 'cloudbase'、'hunyuan-exp' 或 'custom-xxx'）
     */
    createModel(groupName: string): ChatModel {
        const ai = resolveAi(this.app)
        const create = ai['createModel']
        if (!isFunction(create)) {
            throw new CloudBaseSdkError('AI_MODEL_UNAVAILABLE', 'ai', '当前 SDK 不支持 ai.createModel')
        }
        return new ChatModel(toRecord(create(groupName)))
    }

    /** 注册函数工具供模型调用 */
    registerFunctionTool(tool: FunctionTool): void {
        const ai = resolveAi(this.app)
        const register = ai['registerFunctionTool']
        if (!isFunction(register)) {
            throw new CloudBaseSdkError('AI_TOOL_UNAVAILABLE', 'ai', '当前 SDK 不支持 ai.registerFunctionTool')
        }
        register(tool)
    }

    /** 获取智能体服务 */
    getBot(): BotService {
        const ai = resolveAi(this.app)
        const getBot = ai['getBot']
        if (!isFunction(getBot)) {
            throw new CloudBaseSdkError('AI_BOT_UNAVAILABLE', 'ai', '当前 SDK 不支持 ai.getBot')
        }
        return new BotService(getBot())
    }
}
