/**
 * 健康检查的配置收口：本函数唯一读取 process.env 的地方，解析结果按进程缓存。
 * 复用约定：判定逻辑复用 shared/config-probe 的纯函数，避免与业务函数互相引用；
 * 只关心平台必需项，不解析任何微信业务参数。
 * 关键约束：解析失败不抛错（探针语义），只把缺项名称交给调用方；绝不回显配置取值。
 */
import { probePlatformConfig, type PlatformConfigProbe } from '../../../shared/config-probe'

let cachedProbe: PlatformConfigProbe | null = null

/** 取平台配置探针结果：首次调用解析并缓存，环境变量变更需重启实例 */
export function getPlatformConfig(): PlatformConfigProbe {
    if (cachedProbe === null) {
        cachedProbe = probePlatformConfig(process.env)
    }
    return cachedProbe
}

/** 仅供测试重置缓存 */
export function resetPlatformConfigCache(): void {
    cachedProbe = null
}
