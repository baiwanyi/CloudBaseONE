/**
 * 云开发用量服务：读取环境、套餐、资源点与模块消耗，并输出白名单 DTO。
 * 复用约定：管理 API 经 tcb-api 调用，缓存与熔断状态由调用方注入存储适配器，
 * 客户端、超时与 key 结构集中在配置中；本模块不读环境变量、不依赖具体数据库实现。
 * 关键约束：凭据缺失、熔断打开或 API 失败时一律返回 isLive=false 降级快照，降级数据不写缓存；
 * 缓存只保存 15 分钟且仅缓存真实数据；熔断写回失败只降级，不得影响响应。
 */
import { callTcbApi, type TcbApiConfig } from './tcb-api'
import {
    createCircuitBreaker,
    runSideEffectSafely,
    type CircuitBreaker,
    type CircuitFailureKind,
    type CircuitStore,
} from '../../runtime/src/middleware'

/** 缓存类型标记：与旧版缓存文档形状保持一致 */
const CACHE_TYPE = 'current'
/** 缓存有效期：与前端 15 分钟轮询对齐 */
const CACHE_TTL_MS = 15 * 60 * 1000
/** 强制刷新的服务端最小间隔：防止已鉴权设备高频打上游 */
const FORCE_MIN_INTERVAL_MS = 60 * 1000
/** 熔断作用域：云开发信息查询的上游是 TCB 管理 API */
const UPSTREAM_SCOPE = 'usage:getInfo'
/** 熔断状态缓存：一致性靠落库，缓存只减少读 */
const CIRCUIT_CACHE_TTL_MS = 5_000
/** 网络错误连续失败阈值与熔断时长 */
const NETWORK_FAILURE_THRESHOLD = 3
const NETWORK_FAILURE_MS = 30_000
/** 半开探测超时：超时未成功视为失败 */
const PROBE_TIMEOUT_MS = 10_000
/** 限频类上游错误的熔断时长 */
const QUOTA_OPEN_MS = 60_000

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

/** 用法缓存读写适配器：由调用方注入具体的存储实现，键固定为 current */
export interface UsageKvStore {
    readonly read: () => Promise<Record<string, unknown> | null>
    readonly write: (value: Record<string, unknown>) => Promise<void>
}

/** 用量服务依赖：配置、缓存存储与熔断器 */
export interface UsageServiceOptions {
    readonly config: TcbApiConfig
    readonly cache: UsageKvStore
    readonly breaker: CircuitBreaker
}

/** 用量服务能力 */
export interface UsageService {
    readonly getInfo: (options?: { readonly force?: boolean }) => Promise<CloudbaseInfoData>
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
        typeof credits['quota'] === 'number' && Number.isFinite(credits['quota']) &&
        typeof credits['packageUsed'] === 'number' && Number.isFinite(credits['packageUsed']) &&
        typeof credits['remaining'] === 'number' && Number.isFinite(credits['remaining']) &&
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
function fallbackData(config: TcbApiConfig): CloudbaseInfoData {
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

/**
 * 上游失败分类：只有网络与限频类值得熔断。
 * 权限类（凭证/授权）属配置问题，熔断只会延长故障恢复时间；
 * 业务类错误说明上游可用，不应触发熔断。
 */
export function classifyUpstreamFailure(error: unknown): CircuitFailureKind {
    if (!(error instanceof Error)) {
        return 'business'
    }
    const message = error.message
    if (error.name === 'TimeoutError' || error.name === 'AbortError' || message.includes('fetch failed')) {
        return 'network'
    }
    if (/HTTP 5\d\d/u.test(message)) {
        return 'network'
    }
    if (/HTTP 4\d\d/u.test(message) || message.includes('AuthFailure') || message.includes('Unauthorized')) {
        return 'permission'
    }
    if (message.includes('LimitExceeded')) {
        return 'quota'
    }
    return 'business'
}

/** 打开时长：仅限频类按固定时长熔断，其余走网络连续失败阈值或不熔断 */
function openDurationMs(kind: CircuitFailureKind): number | null {
    return kind === 'quota' ? QUOTA_OPEN_MS : null
}

/**
 * 创建用量查询专用熔断器：作用域名规范化为字母数字与连字符，避免存储主键含非法字符。
 * 调用方按进程单例持有并注入 createUsageService，保证熔断状态缓存跨请求复用。
 */
export function createUsageCircuitBreaker(circuitStore: CircuitStore): CircuitBreaker {
    return createCircuitBreaker({
        store: circuitStore,
        cacheTtlMs: CIRCUIT_CACHE_TTL_MS,
        recordId: (scope: string): string => `circuit-${scope.replace(/[^A-Za-z0-9_-]/gu, '-')}`,
        openDurationMs,
        networkFailureThreshold: NETWORK_FAILURE_THRESHOLD,
        networkFailureMs: NETWORK_FAILURE_MS,
        probeTimeoutMs: PROBE_TIMEOUT_MS,
        circuitOpen: (retryAfterSeconds: number): Error =>
            new Error(`上游熔断中，${String(retryAfterSeconds)} 秒后重试`),
    })
}

/** 管理 API 是否具备调用条件 */
function canQueryManagementApi(config: TcbApiConfig): boolean {
    return config.secretId !== null && config.secretKey !== null
}

/**
 * 创建用量服务。
 * @param options 配置、缓存存储与熔断器
 * @returns 用量查询能力：普通调用按 15 分钟缓存，force 至少间隔 60 秒才打上游
 */
export function createUsageService(options: UsageServiceOptions): UsageService {
    const { config, cache, breaker } = options

    /** 读取指定新鲜度内的真实快照 */
    async function readCache(maxAgeMs: number): Promise<CloudbaseInfoData | null> {
        const raw = await cache.read()
        if (raw === null || raw['type'] !== CACHE_TYPE || !isRecord(raw['data'])) return null
        const createdAt = raw['createdAt']
        if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || createdAt > Date.now() || Date.now() - createdAt > maxAgeMs) return null
        const data = raw['data']
        return isCloudbaseInfoData(data) ? data : null
    }

    /** 写入当前快照 */
    async function writeCache(data: CloudbaseInfoData): Promise<void> {
        await cache.write({
            type: CACHE_TYPE,
            data,
            createdAt: Date.now(),
        })
    }

    /** 实时查询管理 API 并聚合 */
    async function queryLive(): Promise<CloudbaseInfoData> {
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

    /** 获取云开发信息：普通调用按 15 分钟缓存；force 至少间隔 60 秒才打上游 */
    async function getInfo(request?: { readonly force?: boolean }): Promise<CloudbaseInfoData> {
        const maxAge = request?.force === true ? FORCE_MIN_INTERVAL_MS : CACHE_TTL_MS
        try {
            const cached = await readCache(maxAge)
            if (cached !== null) return cached
        } catch {
            // 缓存读取失败视为未命中
        }
        if (!canQueryManagementApi(config)) return fallbackData(config)
        const scopes: readonly string[] = [UPSTREAM_SCOPE]
        try {
            await breaker.assertClosed(scopes)
        } catch {
            // 熔断打开：直接返回降级快照，不再打上游（前端按 isLive=false 区分）
            return fallbackData(config)
        }
        let data: CloudbaseInfoData
        try {
            data = await queryLive()
        } catch (error) {
            await runSideEffectSafely('circuit-failure', (): Promise<void> =>
                breaker.failure(scopes, null, classifyUpstreamFailure(error)))
            return fallbackData(config)
        }
        await runSideEffectSafely('circuit-success', (): Promise<void> => breaker.success(scopes))
        try {
            await writeCache(data)
        } catch {
            // 缓存写入失败不影响本次返回
        }
        return data
    }

    return { getInfo }
}
