/**
 * AI 服务封装单元测试：文本生成、主备模型回退、超时透传、JSON 自愈重试、流式错误归一与入参校验。
 * 复用约定：通过注入桩 AiRuntime 断言发给官方端口的 model/messages/options，不访问真实模型；
 * 错误分类通过构造带 status/name 的 Error 覆盖。
 * 关键约束：仅可重试错误回退备用模型；参数非法不触发模型调用；JSON 修复最多 maxJsonRetries 次；
 * 超时限制在 60000–120000 毫秒；流式消费错误必须归一为 AiServiceError。
 */
import { describe, expect, it } from 'vitest'
import {
    AiServiceError,
    createAiService,
    DEFAULT_AI_MODEL_POLICY,
    DEFAULT_AI_TIMEOUT_MS,
    normalizeAiError,
    type AiMessage,
    type AiModelOutput,
    type AiModelRequest,
    type AiModelStreamOutput,
    type AiRuntime,
    type AiUsage,
} from '../../packages/ai/src'

/** 异步迭代生成器：按顺序产出字符串块 */
async function* chunksOf(values: readonly string[]): AsyncGenerator<string, void, unknown> {
    for (const value of values) {
        yield value
    }
}

/** 构造带 HTTP 状态字段的测试错误 */
function httpError(status: number, message: string): Error & { status: number } {
    return Object.assign(new Error(message), { status })
}

/** 桩运行时：记录请求、超时与 provider，并按回调返回结果 */
function createRuntimeStub(options: {
    readonly generate?: (request: AiModelRequest, timeoutMs: number | undefined) => Promise<AiModelOutput>
    readonly stream?: (request: AiModelRequest, timeoutMs: number | undefined) => Promise<AiModelStreamOutput>
}): {
    readonly runtime: AiRuntime
    readonly requests: AiModelRequest[]
    readonly timeouts: (number | undefined)[]
    readonly providers: string[]
} {
    const requests: AiModelRequest[] = []
    const timeouts: (number | undefined)[] = []
    const providers: string[] = []
    const runtime: AiRuntime = {
        createModel: (provider): ReturnType<AiRuntime['createModel']> => {
            providers.push(provider)
            return {
                generateText: async (request, callOptions): Promise<AiModelOutput> => {
                    requests.push(request)
                    timeouts.push(callOptions?.timeout)
                    if (options.generate === undefined) throw new Error('未配置 generate 桩')
                    return options.generate(request, callOptions?.timeout)
                },
                streamText: async (request, callOptions): Promise<AiModelStreamOutput> => {
                    requests.push(request)
                    timeouts.push(callOptions?.timeout)
                    if (options.stream === undefined) throw new Error('未配置 stream 桩')
                    return options.stream(request, callOptions?.timeout)
                },
            }
        },
    }
    return { runtime, requests, timeouts, providers }
}

/** 常用返回用量 */
const USAGE: AiUsage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }

/** 断言异步调用以指定错误码的 AiServiceError 拒绝 */
async function expectAiError(handler: () => Promise<unknown>, code: string): Promise<AiServiceError> {
    try {
        await handler()
    } catch (error) {
        if (AiServiceError.is(error)) {
            expect(error.code).toBe(code)
            return error
        }
        throw error
    }
    throw new Error(`预期抛出 AiServiceError(${code})，实际未抛出`)
}

describe('错误归一', () => {
    it('超时、权限、输入、限流、模型不可用、上游与网络分类正确', () => {
        expect(normalizeAiError(Object.assign(new Error('timeout'), { name: 'TimeoutError' }), 'm').code).toBe('AI_TIMEOUT')
        expect(normalizeAiError(Object.assign(new Error('aborted'), { name: 'AbortError' }), 'm').code).toBe('AI_TIMEOUT')
        expect(normalizeAiError(httpError(401, 'Unauthorized'), 'm')).toMatchObject({
            code: 'AI_PERMISSION_DENIED',
            category: 'permission',
            retryable: false,
        })
        expect(normalizeAiError(httpError(400, 'bad request'), 'm')).toMatchObject({
            code: 'AI_INPUT_INVALID',
            retryable: false,
        })
        expect(normalizeAiError(httpError(429, 'too many requests'), 'm')).toMatchObject({
            code: 'AI_RATE_LIMITED',
            category: 'quota',
            retryable: true,
        })
        expect(normalizeAiError(httpError(404, 'not found'), 'm')).toMatchObject({
            code: 'AI_MODEL_UNAVAILABLE',
            retryable: true,
        })
        expect(normalizeAiError(httpError(503, 'unavailable'), 'm')).toMatchObject({
            code: 'AI_UPSTREAM_ERROR',
            retryable: true,
        })
        expect(normalizeAiError(new Error('fetch failed'), 'm')).toMatchObject({
            code: 'AI_NETWORK_ERROR',
            category: 'network',
            retryable: true,
        })
        expect(normalizeAiError(new Error('unexpected'), 'm')).toMatchObject({
            code: 'AI_UPSTREAM_ERROR',
            retryable: false,
        })
    })

    it('已是 AiServiceError 时原样返回', () => {
        const original = new AiServiceError({
            code: 'AI_TIMEOUT',
            message: 'AI 调用超时，请稍后重试',
            category: 'timeout',
            retryable: true,
            model: 'm',
        })
        expect(normalizeAiError(original, 'other')).toBe(original)
    })
})

describe('文本生成', () => {
    it('使用默认策略与超时，请求字段名映射为官方口径', async () => {
        const stub = createRuntimeStub({ generate: async () => ({ text: 'hello', usage: USAGE }) })
        const service = createAiService({ ai: stub.runtime })

        const result = await service.generateText({
            messages: [{ role: 'user', content: '你好' }],
            temperature: 0.3,
            topP: 0.8,
        })

        expect(result).toEqual({ text: 'hello', model: 'hy4-flash', usage: USAGE })
        expect(stub.providers).toEqual(['cloudbase'])
        expect(stub.requests).toEqual([
            {
                model: 'hy4-flash',
                messages: [{ role: 'user', content: '你好' }],
                temperature: 0.3,
                top_p: 0.8,
            },
        ])
        expect(stub.timeouts).toEqual([DEFAULT_AI_TIMEOUT_MS])
        expect(DEFAULT_AI_MODEL_POLICY.fallbacks).toEqual(['deepseek-v4-flash'])
    })

    it('主模型网络失败时回退备用模型', async () => {
        const stub = createRuntimeStub({
            generate: async (request): Promise<AiModelOutput> => {
                if (request.model === 'hy4-flash') throw new Error('fetch failed')
                return { text: 'from-fallback', usage: USAGE }
            },
        })
        const service = createAiService({ ai: stub.runtime })

        const result = await service.generateText({ messages: [{ role: 'user', content: 'hi' }] })

        expect(result.model).toBe('deepseek-v4-flash')
        expect(result.text).toBe('from-fallback')
        expect(stub.requests.map((request) => request.model)).toEqual(['hy4-flash', 'deepseek-v4-flash'])
    })

    it('权限与未知错误不回退备用模型', async () => {
        const stub = createRuntimeStub({
            generate: async () => {
                throw httpError(403, 'Forbidden')
            },
        })
        const service = createAiService({ ai: stub.runtime })

        await expectAiError(
            () => service.generateText({ messages: [{ role: 'user', content: 'hi' }] }),
            'AI_PERMISSION_DENIED',
        )
        expect(stub.requests).toHaveLength(1)

        const unknownStub = createRuntimeStub({
            generate: async () => {
                throw new Error('unexpected')
            },
        })
        const unknownService = createAiService({ ai: unknownStub.runtime })
        await expectAiError(
            () => unknownService.generateText({ messages: [{ role: 'user', content: 'hi' }] }),
            'AI_UPSTREAM_ERROR',
        )
        expect(unknownStub.requests).toHaveLength(1)
    })

    it('空响应视为可重试错误并回退', async () => {
        const stub = createRuntimeStub({
            generate: async (request): Promise<AiModelOutput> => {
                if (request.model === 'hy4-flash') return { text: '   ', usage: USAGE }
                return { text: 'ok', usage: USAGE }
            },
        })
        const service = createAiService({ ai: stub.runtime })

        const result = await service.generateText({ messages: [{ role: 'user', content: 'hi' }] })

        expect(result.model).toBe('deepseek-v4-flash')
        expect(stub.requests).toHaveLength(2)

        const allEmpty = createRuntimeStub({ generate: async () => ({ text: '', usage: USAGE }) })
        const emptyService = createAiService({ ai: allEmpty.runtime })
        await expectAiError(
            () => emptyService.generateText({ messages: [{ role: 'user', content: 'hi' }] }),
            'AI_EMPTY_RESPONSE',
        )
        expect(allEmpty.requests).toHaveLength(2)
    })

    it('options.model 覆盖主模型且候选去重后拼接备用模型', async () => {
        const stub = createRuntimeStub({ generate: async () => ({ text: 'ok', usage: USAGE }) })
        const service = createAiService({ ai: stub.runtime })

        const result = await service.generateText(
            { messages: [{ role: 'user', content: 'hi' }] },
            { model: 'deepseek-v4-flash', timeoutMs: 60_000 },
        )

        expect(result.model).toBe('deepseek-v4-flash')
        expect(stub.timeouts).toEqual([60_000])
    })

    it('构造与单次超时越界被拒绝', async () => {
        const stub = createRuntimeStub({ generate: async () => ({ text: 'ok', usage: USAGE }) })
        expect(() => createAiService({ ai: stub.runtime, timeoutMs: 59_999 })).toThrow('超时必须是')
        const service = createAiService({ ai: stub.runtime, timeoutMs: 120_000 })
        await expectAiError(
            () => service.generateText({ messages: [{ role: 'user', content: 'hi' }] }, { timeoutMs: 120_001 }),
            'AI_INPUT_INVALID',
        )
        expect(stub.requests).toHaveLength(0)
    })

    it('非法入参在调用模型前被拒绝', async () => {
        const stub = createRuntimeStub({ generate: async () => ({ text: 'ok', usage: USAGE }) })
        const service = createAiService({ ai: stub.runtime })

        await expectAiError(() => service.generateText({ messages: [] }), 'AI_INPUT_INVALID')
        await expectAiError(
            () => service.generateText({ messages: [{ role: 'user', content: '' }] }),
            'AI_INPUT_INVALID',
        )
        const invalidRoleMessages: unknown = [{ role: 'tool', content: 'x' }]
        await expectAiError(
            () => service.generateText({ messages: invalidRoleMessages as readonly AiMessage[] }),
            'AI_INPUT_INVALID',
        )
        await expectAiError(
            () => service.generateText({ messages: [{ role: 'user', content: 'hi' }], temperature: Number.NaN }),
            'AI_INPUT_INVALID',
        )
        await expectAiError(
            () => service.generateText({ messages: [{ role: 'user', content: 'hi' }] }, { model: '  ' }),
            'AI_INPUT_INVALID',
        )
        expect(stub.requests).toHaveLength(0)
    })
})

describe('JSON 生成与自愈重试', () => {
    it('解析纯 JSON 与 Markdown 代码围栏', async () => {
        const plain = createRuntimeStub({ generate: async () => ({ text: '{"score":90}', usage: USAGE }) })
        const service = createAiService({ ai: plain.runtime })

        const generated = await service.generateJson<{ score: number }>({ messages: [{ role: 'user', content: '评分' }] })

        expect(generated).toEqual({ text: '{"score":90}', model: 'hy4-flash', usage: USAGE, data: { score: 90 }, attempts: 1 })
        expect(plain.requests[0]?.messages[0]?.role).toBe('system')

        const fenced = createRuntimeStub({ generate: async () => ({ text: '```json\n{"a":1}\n```', usage: USAGE }) })
        const fencedService = createAiService({ ai: fenced.runtime })
        expect((await fencedService.generateJson({ messages: [{ role: 'user', content: 'x' }] })).data).toEqual({ a: 1 })
    })

    it('截断或非法输出触发修复对话并在成功后返回 attempts=2', async () => {
        let calls = 0
        const stub = createRuntimeStub({
            generate: async (): Promise<AiModelOutput> => {
                calls += 1
                if (calls === 1) return { text: '{"score":', usage: USAGE }
                return { text: '{"score":85}', usage: USAGE }
            },
        })
        const service = createAiService({ ai: stub.runtime })

        const result = await service.generateJson<{ score: number }>({ messages: [{ role: 'user', content: '评分' }] })

        expect(result.data).toEqual({ score: 85 })
        expect(result.attempts).toBe(2)
        expect(stub.requests).toHaveLength(2)
        const secondRequest = stub.requests[1]
        expect(secondRequest?.messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user'])
        expect(secondRequest?.messages[2]?.content).toBe('{"score":')
    })

    it('重试耗尽抛 AI_INVALID_JSON，maxJsonRetries=0 不重试', async () => {
        const stub = createRuntimeStub({ generate: async () => ({ text: '不是 JSON', usage: USAGE }) })
        const service = createAiService({ ai: stub.runtime })

        await expectAiError(
            () => service.generateJson({ messages: [{ role: 'user', content: 'x' }] }),
            'AI_INVALID_JSON',
        )
        expect(stub.requests).toHaveLength(2)

        const noRetry = createRuntimeStub({ generate: async () => ({ text: '不是 JSON', usage: USAGE }) })
        const noRetryService = createAiService({ ai: noRetry.runtime })
        await expectAiError(
            () => noRetryService.generateJson({ messages: [{ role: 'user', content: 'x' }] }, { maxJsonRetries: 0 }),
            'AI_INVALID_JSON',
        )
        expect(noRetry.requests).toHaveLength(1)

        await expectAiError(
            () => service.generateJson({ messages: [{ role: 'user', content: 'x' }] }, { maxJsonRetries: 4 }),
            'AI_INPUT_INVALID',
        )
    })
})

describe('流式生成', () => {
    it('返回文本流并归一 usage', async () => {
        const stub = createRuntimeStub({
            stream: async () => ({
                textStream: chunksOf(['你', '好']),
                usage: Promise.resolve(USAGE),
            }),
        })
        const service = createAiService({ ai: stub.runtime })

        const result = await service.streamText({ messages: [{ role: 'user', content: 'hi' }] })

        const received: string[] = []
        for await (const chunk of result.textStream) {
            received.push(chunk)
        }
        expect(received).toEqual(['你', '好'])
        expect(result.model).toBe('hy4-flash')
        expect(await result.usage).toEqual(USAGE)
        expect(stub.timeouts).toEqual([DEFAULT_AI_TIMEOUT_MS])
    })

    it('启动阶段可重试错误回退备用模型，消费阶段错误归一', async () => {
        const fallbackStub = createRuntimeStub({
            stream: async (request): Promise<AiModelStreamOutput> => {
                if (request.model === 'hy4-flash') throw new Error('fetch failed')
                return { textStream: chunksOf(['ok']), usage: Promise.resolve(USAGE) }
            },
        })
        const fallbackService = createAiService({ ai: fallbackStub.runtime })
        const fallbackResult = await fallbackService.streamText({ messages: [{ role: 'user', content: 'hi' }] })
        expect(fallbackResult.model).toBe('deepseek-v4-flash')

        const failingStub = createRuntimeStub({
            stream: async () => ({
                textStream: (async function* (): AsyncGenerator<string, void, unknown> {
                    yield 'a'
                    throw new Error('socket hang up')
                })(),
                usage: Promise.resolve(USAGE),
            }),
        })
        const failingService = createAiService({ ai: failingStub.runtime })
        const failingResult = await failingService.streamText({ messages: [{ role: 'user', content: 'hi' }] })
        let caught: unknown = null
        try {
            for await (const _chunk of failingResult.textStream) {
                // 消费全部块直到出错
            }
        } catch (error) {
            caught = error
        }
        expect(AiServiceError.is(caught)).toBe(true)
        if (AiServiceError.is(caught)) {
            expect(caught.code).toBe('AI_NETWORK_ERROR')
        }
    })
})
