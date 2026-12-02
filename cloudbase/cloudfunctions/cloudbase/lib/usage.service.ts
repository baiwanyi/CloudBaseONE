/**
 * 云开发信息聚合：读取环境、套餐、资源点与模块消耗，并输出前端白名单 DTO。
 * 复用约定：管理 API 仅由本模块经 tcb-api 调用；会话鉴权在入口完成，本模块不接触用户入参。
 * 关键约束：凭证缺失或 API 失败时返回 isLive=false 降级快照；降级数据不写缓存；
 * 缓存固定文档只保存 15 分钟，且仅缓存真实数据。
 */
import { canQueryManagementApi, type CloudbaseFunctionConfig } from './config'
import { createStore, USAGE_CACHE_COLLECTION } from './store'
import { callTcbApi } from './tcb-api'

/** 缓存文档 id */
const CURRENT_DOC_ID = 'current'
/** 缓存有效期：与前端 15 分钟轮询对齐 */
const CACHE_TTL_MS = 15 * 60 * 1000
/** 模块中文名 */
const MODULE_LABELS: Readonly<Record<string, string>> = {
    SCF: '云函数',
    FLEXDB: 'NoSQL',
    TDSQL: 'MySQL',
    PostgreSQL: 'PostgreSQL',
    AI: '大模型',
    EKS: '云托管',
    COS: '云存储',
    HOSTING: '静态托管',
    Auth: '用户权限',
    APIInvocation: 'API 调用',
    HTTPInvocation: 'HTTP 调用',
    VM: '主机',
    Workflow: '工作流',
    Token: 'Token',
    Other: '其他',
}

/** 查询模块清单 */
const CREDITS_MODULES = [
    'SCF',
    'FLEXDB',
    'TDSQL',
    'PostgreSQL',
    'AI',
    'EKS',
    'COS',
    'HOSTING',
    'Auth',
    'APIInvocation',
    'HTTPInvocation',
    'Workflow',
    'Other',
]

/** 套餐月费映射 */
const PACKAGE_FEES: Readonly<Record<string, number>> = {
    baas_free: 0,
    baas_personal: 39.9,
    baas_small: 99,
    baas_basic: 199,
    baas_standard: 399,
    baas_pro: 899,
    baas_enterprise: 1599,
}

/** 套餐资源点兜底额度 */
const PACKAGE_CREDITS: Readonly<Record<string, number>> = {
    baas_free: 3000,
    baas_personal: 40000,
    baas_small: 40000,
    baas_basic: 130000,
    baas_standard: 330000,
    baas_pro: 1000000,
    baas_enterprise: 1500000,
    baas_enterprise_plus: 6500000,
}

/** 云开发信息 DTO */
export interface CloudbaseInfoData {
    readonly env: {
        readonly alias: string
        readonly maskedEnvId: string
        readonly status: string
        readonly region: string
        readonly packageId: string
        readonly packageName: string
    }
    readonly billing: {
        readonly packageFee: number
        readonly expireTime: string
        readonly isAutoRenew: boolean
    }
    readonly credits: {
        readonly periodStart: string
        readonly periodEnd: string
        readonly quota: number
        readonly packageUsed: number
        readonly packageResourceUsed: number
        readonly overage: number
        readonly historyUsed: number
        readonly remaining: number
        readonly isOverQuota: boolean
        readonly modules: readonly {
            readonly module: string
            readonly label: string
            readonly credits: number
        }[]
    }
    readonly isLive: boolean
    readonly fetchedAt: number
}

/** 判断是否为对象 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 收窄对象数组 */
function readRecordArray(value: unknown): Record<string, unknown>[] {
    if (!Array.isArray(value)) return []
    return value.filter(isRecord)
}

/** 读取数值字段 */
function readNumber(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** 收窄缓存中的云开发信息 DTO */
function isCloudbaseInfoData(value: unknown): value is CloudbaseInfoData {
    if (!isRecord(value) || value['isLive'] !== true || typeof value['fetchedAt'] !== 'number') return false
    if (!isRecord(value['env']) || !isRecord(value['billing']) || !isRecord(value['credits'])) return false
    const credits = value['credits']
    return (
        typeof credits['quota'] === 'number' &&
        typeof credits['packageUsed'] === 'number' &&
        typeof credits['remaining'] === 'number' &&
        Array.isArray(credits['modules'])
    )
}

/** 日期格式化为 YYYY-MM-DD */
function formatDate(value: Date): string {
    const year = value.getFullYear()
    const month = String(value.getMonth() + 1).padStart(2, '0')
    const day = String(value.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
}

/** 把 API 返回的日期字段收窄为 YYYY-MM-DD */
function toDateString(value: unknown, fallback: string): string {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10)
    if (typeof value === 'number' && Number.isFinite(value)) return formatDate(new Date(value))
    return fallback
}

/** 脱敏环境 ID：只保留尾 8 位 */
function maskEnvId(envId: string): string {
    return envId.length <= 8 ? envId : `••••${envId.slice(-8)}`
}

/** 从套餐计划里解析资源点额度 */
function readPlanCredits(value: unknown): number | null {
    if (!isRecord(value)) return null
    const raw = value['ResourceLimit']
    if (typeof raw !== 'string' || raw.length === 0) return null
    try {
        const parsed: unknown = JSON.parse(raw)
        if (!isRecord(parsed)) return null
        const credits = parsed['Credits']
        if (!isRecord(credits)) return null
        const max = credits['MaxSize']
        return typeof max === 'number' && Number.isFinite(max) ? max : null
    } catch {
        return null
    }
}

/** 生成降级快照 */
function fallbackData(config: CloudbaseFunctionConfig): CloudbaseInfoData {
    const now = new Date()
    const periodStart = formatDate(new Date(now.getFullYear(), now.getMonth(), 1))
    return {
        env: {
            alias: '',
            maskedEnvId: maskEnvId(config.envId),
            status: '',
            region: config.region ?? '',
            packageId: '',
            packageName: '',
        },
        billing: { packageFee: 0, expireTime: '', isAutoRenew: false },
        credits: {
            periodStart,
            periodEnd: formatDate(now),
            quota: 0,
            packageUsed: 0,
            packageResourceUsed: 0,
            overage: 0,
            historyUsed: 0,
            remaining: 0,
            isOverQuota: false,
            modules: [],
        },
        isLive: false,
        fetchedAt: 0,
    }
}

/** 云开发信息服务 */
export class CloudbaseInfoService {
    private readonly config: CloudbaseFunctionConfig
    private readonly store: ReturnType<typeof createStore>

    public constructor(config: CloudbaseFunctionConfig) {
        this.config = config
        this.store = createStore(config)
    }

    /** 获取云开发信息：缓存优先，强制刷新或缓存失效时实时查询 */
    public async getInfo(options?: { readonly force?: boolean }): Promise<CloudbaseInfoData> {
        if (options?.force !== true) {
            try {
                const cached = await this.readCache()
                if (cached !== null) return cached
            } catch {
                // 缓存读取失败视为未命中
            }
        }
        if (!canQueryManagementApi(this.config)) return fallbackData(this.config)
        try {
            const data = await this.queryLive()
            try {
                await this.writeCache(data)
            } catch {
                // 缓存写入失败不影响本次返回
            }
            return data
        } catch {
            return fallbackData(this.config)
        }
    }

    /** 读取 15 分钟内真实快照 */
    private async readCache(): Promise<CloudbaseInfoData | null> {
        const raw = await this.store.getDoc(USAGE_CACHE_COLLECTION, CURRENT_DOC_ID)
        if (raw === null || raw['type'] !== 'current' || !isRecord(raw['data'])) return null
        const createdAt = raw['createdAt']
        if (typeof createdAt !== 'number' || Date.now() - createdAt > CACHE_TTL_MS) return null
        const data = raw['data']
        return isCloudbaseInfoData(data) ? data : null
    }

    /** 写入当前快照 */
    private async writeCache(data: CloudbaseInfoData): Promise<void> {
        await this.store.setDoc(USAGE_CACHE_COLLECTION, CURRENT_DOC_ID, {
            type: 'current',
            data,
            createdAt: Date.now(),
        })
    }

    /** 实时查询管理 API 并聚合 */
    private async queryLive(): Promise<CloudbaseInfoData> {
        const config = this.config
        const now = new Date()
        const fallbackStart = formatDate(new Date(now.getFullYear(), now.getMonth(), 1))
        const fallbackEnd = formatDate(now)

        // 用量查询必须与计费周期对齐，先取周期再查汇总与明细
        const circle = await callTcbApi<Record<string, unknown>>(config, 'DescribeEnvAccountCircle', {})
        const periodStart = toDateString(circle['StartTime'], fallbackStart)
        const periodEnd = toDateString(circle['EndTime'], fallbackEnd)

        const [envsResult, billingResult, usageResult, detailResult] = await Promise.allSettled([
            callTcbApi<Record<string, unknown>>(config, 'DescribeEnvs', {}),
            callTcbApi<Record<string, unknown>>(config, 'DescribeBillingInfo', {}),
            callTcbApi<Record<string, unknown>>(config, 'DescribeCreditsUsage', {
                StartDate: periodStart,
                EndDate: periodEnd,
            }),
            callTcbApi<Record<string, unknown>>(config, 'DescribeCreditsUsageDetail', {
                Modules: CREDITS_MODULES,
                StartDate: periodStart,
                EndDate: periodEnd,
                NeedUsageDetails: false,
            }),
        ])
        if (envsResult.status === 'rejected' || usageResult.status === 'rejected') {
            throw new Error('查询环境或资源点失败')
        }

        const envList = readRecordArray(envsResult.value['EnvList'])
        const env = envList.find((item) => item['EnvId'] === config.envId) ?? envList[0] ?? {}
        const packageId = typeof env['PackageId'] === 'string' ? env['PackageId'] : ''
        const packageName = typeof env['PackageName'] === 'string' ? env['PackageName'] : ''
        const alias = typeof env['Alias'] === 'string' ? env['Alias'] : ''
        const status = typeof env['Status'] === 'string' ? env['Status'] : ''

        let quota = PACKAGE_CREDITS[packageId] ?? 0
        try {
            const plans = await callTcbApi<Record<string, unknown>>(config, 'DescribeEnvPlans', {
                PackageId: packageId,
            })
            const planCredits = readRecordArray(plans['PlanList'])
                .map((item) => readPlanCredits(item))
                .find((value): value is number => value !== null)
            if (planCredits !== undefined) quota = planCredits
        } catch {
            // 套餐计划查询失败时保留本地额度映射
        }

        const billingList =
            billingResult.status === 'fulfilled' ? readRecordArray(billingResult.value['EnvBillingInfoList']) : []
        const billing = billingList[0] ?? {}
        const usage = usageResult.value
        const packageUsed = readNumber(usage['DeductValue'])
        const packageResourceUsed = readNumber(usage['PackageDeductValue'])
        const overage = readNumber(usage['ReportValue'])
        const historyUsed = readNumber(usage['HistoryDeducted'])
        const modules =
            detailResult.status === 'fulfilled'
                ? readRecordArray(detailResult.value['Usages'])
                      .filter(
                          (item) =>
                              readNumber(item['CreditsValue']) > 0 &&
                              typeof item['Module'] === 'string' &&
                              item['Module'].length > 0,
                      )
                      .map((item) => {
                          const module = typeof item['Module'] === 'string' ? item['Module'] : ''
                          return {
                              module,
                              label: MODULE_LABELS[module] ?? (module || '其他'),
                              credits: readNumber(item['CreditsValue']),
                          }
                      })
                : []

        return {
            env: {
                alias,
                maskedEnvId: maskEnvId(config.envId),
                status,
                region: config.region ?? '',
                packageId,
                packageName,
            },
            billing: {
                packageFee: PACKAGE_FEES[packageId] ?? 0,
                expireTime: typeof billing['ExpireTime'] === 'string' ? billing['ExpireTime'] : '',
                isAutoRenew: billing['IsAutoRenew'] === true,
            },
            credits: {
                periodStart,
                periodEnd,
                quota,
                packageUsed,
                packageResourceUsed,
                overage,
                historyUsed,
                remaining: quota - packageUsed,
                isOverQuota: quota > 0 && quota - packageUsed < 0,
                modules,
            },
            isLive: true,
            fetchedAt: Date.now(),
        }
    }
}
