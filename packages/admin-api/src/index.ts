/**
 * CloudBase 管理面能力出口：TCB 管理 API 调用与云开发用量聚合服务。
 * 复用约定：只从本入口导入，不直接引用内部文件；配置与存储适配器由调用方注入，
 * 本包不读环境变量、不绑定具体数据库实现，函数层按需注入缓存与熔断存储。
 * 关键约束：管理面凭据只经配置传入，不写日志、不回显；用量服务在凭据缺失、熔断或上游失败时
 * 返回 isLive=false 的降级快照，降级数据不写入缓存。
 */
export { callTcbApi, type TcbApiConfig } from './tcb-api'
export {
    classifyUpstreamFailure,
    createUsageCircuitBreaker,
    createUsageService,
    type CloudbaseInfoData,
    type UsageKvStore,
    type UsageService,
    type UsageServiceOptions,
} from './usage'
