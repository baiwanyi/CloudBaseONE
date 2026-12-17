/**
 * AI 模型可用性预检：经 TCB 管理 API 查询环境已启用模型分组与平台托管模型清单。
 * 复用约定：管理 API 复用 admin-api 的 callTcbApi，凭据与环境配置由调用方注入；
 * 默认检查 DEFAULT_AI_MODEL_POLICY 的 provider（cloudbase）与主模型（hy4-flash）。
 * 关键约束：预检只读，不在请求链路自动修改云端模型配置；enableAiModelGroup 仅供运维显式调用；
 * 响应只按 GroupName/Model 字段收窄，不把上游原始响应透出。
 */
import { DEFAULT_AI_MODEL_POLICY } from './service'
import { callTcbApi, type TcbApiConfig } from '../../admin-api/src'

/** 可用性结论 */
export type AiAvailabilityReason =
    | 'available'
    | 'group-not-enabled'
    | 'model-not-enabled'
    | 'model-not-managed'

/** 模型可用性预检结果 */
export interface AiModelAvailability {
    readonly provider: string
    readonly model: string
    readonly isAvailable: boolean
    readonly reason: AiAvailabilityReason
    /** 当前环境该分组下已启用的模型名 */
    readonly enabledModels: readonly string[]
    /** 该模型是否在平台托管模型清单中 */
    readonly isManaged: boolean
}

/** 预检选项：管理面配置与可选检查目标 */
export interface AiPreflightOptions {
    readonly config: TcbApiConfig
    readonly provider?: string
    readonly model?: string
}

/** 判断普通对象：排除 null 与数组 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 收窄分组列表：返回 分组名 → 模型名列表，忽略结构不完整的条目 */
function readGroups(value: unknown): Map<string, string[]> {
    const groups = new Map<string, string[]>()
    if (!Array.isArray(value)) return groups
    for (const item of value) {
        if (!isRecord(item) || typeof item['GroupName'] !== 'string' || item['GroupName'].length === 0) continue
        const groupName = item['GroupName']
        const models = groups.get(groupName) ?? []
        const list = item['Models']
        if (Array.isArray(list)) {
            for (const entry of list) {
                if (isRecord(entry) && typeof entry['Model'] === 'string' && entry['Model'].length > 0) {
                    models.push(entry['Model'])
                }
            }
        }
        groups.set(groupName, models)
    }
    return groups
}

/**
 * 检查目标模型在环境中是否已启用。
 * 同时查询 DescribeAIModels（环境已启用分组）与 DescribeManagedAIModelList（平台托管清单），
 * 任一请求失败直接抛错，不返回降级结论。
 * @param options 管理面配置与可选 provider / model
 * @returns 可用性结论与已启用模型
 */
export async function checkAiModelAvailability(options: AiPreflightOptions): Promise<AiModelAvailability> {
    const provider = (options.provider ?? DEFAULT_AI_MODEL_POLICY.provider).trim()
    const model = (options.model ?? DEFAULT_AI_MODEL_POLICY.primary).trim()
    if (provider.length === 0 || model.length === 0) {
        throw new Error('provider 与 model 不能为空')
    }
    const [enabledResult, managedResult] = await Promise.all([
        callTcbApi<Record<string, unknown>>(options.config, 'DescribeAIModels', {}),
        callTcbApi<Record<string, unknown>>(options.config, 'DescribeManagedAIModelList', {}),
    ])
    const enabledGroups = readGroups(enabledResult['AIModels'])
    const managedGroups = readGroups(managedResult['ManagedAIModelList'])
    const enabledProvider = enabledGroups.get(provider)
    const enabledModels = enabledProvider ?? []
    const managedModels = managedGroups.get(provider) ?? []
    const isManaged = managedModels.includes(model)
    const isAvailable = enabledModels.includes(model)
    let reason: AiAvailabilityReason
    if (isAvailable) {
        reason = 'available'
    } else if (enabledProvider === undefined) {
        reason = 'group-not-enabled'
    } else if (!isManaged) {
        reason = 'model-not-managed'
    } else {
        reason = 'model-not-enabled'
    }
    return { provider, model, isAvailable, reason, enabledModels, isManaged }
}

/**
 * 启用 AI 模型分组（运维操作）：调用 UpdateAIModel 将分组状态置为启用（Status=1）。
 * 仅在运维脚本/受控命令中显式调用，业务请求链路不得自动执行云端配置变更。
 * @param config 管理面配置
 * @param groupName 模型分组名（如 cloudbase）
 */
export async function enableAiModelGroup(config: TcbApiConfig, groupName: string): Promise<void> {
    const name = groupName.trim()
    if (name.length === 0) {
        throw new Error('groupName 不能为空')
    }
    await callTcbApi<Record<string, unknown>>(config, 'UpdateAIModel', { GroupName: name, Status: 1 })
}
