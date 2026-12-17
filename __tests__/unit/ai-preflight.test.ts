/**
 * AI 模型可用性预检单元测试：DescribeAIModels / DescribeManagedAIModelList 收窄、
 * 可用性结论判定与 UpdateAIModel 运维启用调用。
 * 复用约定：通过 vi.stubGlobal 注入 fetch 桩，按 X-TC-Action 返回固定响应；
 * 不访问真实管理面，不读取真实凭据。
 * 关键约束：已启用判定只看环境已启用分组；分组/模型缺失按枚举原因区分；
 * 上游失败与凭据缺失必须抛错，不返回降级结论；预检阶段不调用任何写接口。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkAiModelAvailability, enableAiModelGroup } from '../../packages/ai/src'
import type { TcbApiConfig } from '../../packages/admin-api/src'

/** 测试管理面配置：凭据齐全 */
const CONFIG: TcbApiConfig = {
    envId: 'env-ai-test',
    region: 'ap-shanghai',
    secretId: 'ak-test',
    secretKey: 'sk-test',
    secretToken: null,
}

/** 注入 TCB 管理 API 桩：记录动作与请求体，按动作返回固定响应 */
function stubTcbApi(payloads: Readonly<Record<string, Record<string, unknown>>>): {
    readonly calls: { readonly action: string; readonly body: Record<string, unknown> }[]
} {
    const calls: { readonly action: string; readonly body: Record<string, unknown> }[] = []
    vi.stubGlobal('fetch', async (_input: string, init?: RequestInit): Promise<Response> => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        const action = headers['X-TC-Action'] ?? ''
        const parsed: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
        const body = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : {}
        calls.push({ action, body })
        return new Response(JSON.stringify({ Response: payloads[action] ?? {} }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        })
    })
    return { calls }
}

afterEach(() => {
    vi.unstubAllGlobals()
})

describe('AI 模型可用性预检', () => {
    it('环境已启用目标模型时返回 available', async () => {
        const { calls } = stubTcbApi({
            DescribeAIModels: {
                AIModels: [{ GroupName: 'cloudbase', Models: [{ Model: 'hy4-flash' }, { Model: 'deepseek-v4-flash' }] }],
            },
            DescribeManagedAIModelList: {
                ManagedAIModelList: [{ GroupName: 'cloudbase', Models: [{ Model: 'hy4-flash' }] }],
            },
        })

        const result = await checkAiModelAvailability({ config: CONFIG })

        expect(result).toEqual({
            provider: 'cloudbase',
            model: 'hy4-flash',
            isAvailable: true,
            reason: 'available',
            enabledModels: ['hy4-flash', 'deepseek-v4-flash'],
            isManaged: true,
        })
        expect(calls.map((call) => call.action).sort()).toEqual(['DescribeAIModels', 'DescribeManagedAIModelList'])
        expect(calls.every((call) => call.body['EnvId'] === 'env-ai-test')).toBe(true)
        expect(calls.some((call) => call.action === 'UpdateAIModel')).toBe(false)
    })

    it('分组已启用但目标模型未启用时区分托管与未托管', async () => {
        stubTcbApi({
            DescribeAIModels: {
                AIModels: [{ GroupName: 'cloudbase', Models: [{ Model: 'hy4-flash' }] }],
            },
            DescribeManagedAIModelList: {
                ManagedAIModelList: [{
                    GroupName: 'cloudbase',
                    Models: [{ Model: 'hy4-flash' }, { Model: 'deepseek-v4-flash' }],
                }],
            },
        })

        const managedNotEnabled = await checkAiModelAvailability({
            config: CONFIG,
            model: 'deepseek-v4-flash',
        })

        expect(managedNotEnabled).toMatchObject({
            isAvailable: false,
            reason: 'model-not-enabled',
            isManaged: true,
            enabledModels: ['hy4-flash'],
        })

        stubTcbApi({
            DescribeAIModels: { AIModels: [{ GroupName: 'cloudbase', Models: [] }] },
            DescribeManagedAIModelList: { ManagedAIModelList: [{ GroupName: 'cloudbase', Models: [] }] },
        })

        const notManaged = await checkAiModelAvailability({ config: CONFIG })

        expect(notManaged).toMatchObject({
            isAvailable: false,
            reason: 'model-not-managed',
            isManaged: false,
        })
    })

    it('分组未启用时返回 group-not-enabled', async () => {
        stubTcbApi({
            DescribeAIModels: { AIModels: [] },
            DescribeManagedAIModelList: {
                ManagedAIModelList: [{ GroupName: 'cloudbase', Models: [{ Model: 'hy4-flash' }] }],
            },
        })

        const result = await checkAiModelAvailability({ config: CONFIG })

        expect(result).toMatchObject({
            isAvailable: false,
            reason: 'group-not-enabled',
            isManaged: true,
            enabledModels: [],
        })
    })

    it('支持自定义 provider 与 model，并忽略结构不完整条目', async () => {
        stubTcbApi({
            DescribeAIModels: {
                AIModels: [
                    null,
                    {},
                    { GroupName: 'other', Models: [{ Model: 'x' }] },
                    { GroupName: 'custom', Models: [{ Model: 'm2' }, { Model: 123 }, null] },
                ],
            },
            DescribeManagedAIModelList: { ManagedAIModelList: null },
        })

        const result = await checkAiModelAvailability({ config: CONFIG, provider: 'custom', model: 'm2' })

        expect(result).toEqual({
            provider: 'custom',
            model: 'm2',
            isAvailable: true,
            reason: 'available',
            enabledModels: ['m2'],
            isManaged: false,
        })
    })

    it('空 provider/model 与凭据缺失、上游失败均直接抛错', async () => {
        await expect(checkAiModelAvailability({ config: CONFIG, provider: ' ', model: 'm' }))
            .rejects.toThrow('provider 与 model 不能为空')

        stubTcbApi({})
        await expect(checkAiModelAvailability({ config: { ...CONFIG, secretKey: null } }))
            .rejects.toThrow('缺少 CLOUDBASE_SECRET_ID')

        vi.stubGlobal('fetch', async (): Promise<Response> => new Response('', { status: 500 }))
        await expect(checkAiModelAvailability({ config: CONFIG }))
            .rejects.toThrow('TCB DescribeAIModels HTTP 500')
    })
})

describe('启用 AI 模型分组', () => {
    it('调用 UpdateAIModel 并传入 GroupName 与 Status=1', async () => {
        const { calls } = stubTcbApi({ UpdateAIModel: { RequestId: 'req-1' } })

        await enableAiModelGroup(CONFIG, ' cloudbase ')

        expect(calls).toHaveLength(1)
        expect(calls[0]?.action).toBe('UpdateAIModel')
        expect(calls[0]?.body).toEqual({ EnvId: 'env-ai-test', GroupName: 'cloudbase', Status: 1 })
    })

    it('空分组名在请求前被拒绝', async () => {
        let count = 0
        vi.stubGlobal('fetch', async (): Promise<Response> => {
            count += 1
            return new Response('{}', { status: 200 })
        })

        await expect(enableAiModelGroup(CONFIG, '   ')).rejects.toThrow('groupName 不能为空')
        expect(count).toBe(0)
    })
})
