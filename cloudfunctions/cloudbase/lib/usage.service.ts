/**
 * 云开发信息服务的函数层适配：读取缓存文档与配置，委托框架用量服务完成查询、缓存与熔断。
 * 复用约定：管理 API、DTO 聚合、缓存有效期与熔断策略取自 packages/admin-api；
 * 缓存文档与熔断存储沿用本函数 lib/store 与 lib/circuitStore，保持既有集合契约。
 * 关键约束：环境变量只在 lib/config.ts 读取；缓存文档固定 current 且只保存真实数据；
 * 熔断器保持进程单例，状态落库跨实例共享；凭据缺失、熔断或上游失败返回降级快照。
 */
import { createCircuitStore } from './circuitStore'
import { createStore, USAGE_CACHE_COLLECTION } from './store'
import type { CircuitBreaker } from '../../../packages/runtime/src/middleware'
import type { CloudbaseFunctionConfig } from './config'
import {
    classifyUpstreamFailure,
    createUsageCircuitBreaker,
    createUsageService,
    type CloudbaseInfoData,
    type UsageService,
} from '../../../packages/admin-api/src'

/** 缓存文档 id */
const CURRENT_DOC_ID = 'current'

/** 进程内熔断器：状态缓存必须共享，故做单例；存储每次取当前单例以支持测试重置 */
let breaker: CircuitBreaker | null = null

/** 取得熔断器：惰性创建，避免模块导入时读取环境配置 */
function getBreaker(): CircuitBreaker {
    if (breaker === null) {
        breaker = createUsageCircuitBreaker(createCircuitStore())
    }
    return breaker
}

/** 仅供测试重置熔断器单例 */
export function resetCircuitBreakerForTest(): void {
    breaker = null
}

export { classifyUpstreamFailure, type CloudbaseInfoData }

/** 云开发信息服务 */
export class CloudbaseInfoService {
    private readonly usage: UsageService

    public constructor(config: CloudbaseFunctionConfig) {
        const store = createStore(config)
        this.usage = createUsageService({
            config,
            cache: {
                read: (): Promise<Record<string, unknown> | null> => store.getDoc(USAGE_CACHE_COLLECTION, CURRENT_DOC_ID),
                write: (value: Record<string, unknown>): Promise<void> =>
                    store.setDoc(USAGE_CACHE_COLLECTION, CURRENT_DOC_ID, value),
            },
            breaker: getBreaker(),
        })
    }

    /** 获取云开发信息：普通调用按 15 分钟缓存；force 至少间隔 60 秒才打上游 */
    public getInfo(options?: { readonly force?: boolean }): Promise<CloudbaseInfoData> {
        return this.usage.getInfo(options)
    }
}
