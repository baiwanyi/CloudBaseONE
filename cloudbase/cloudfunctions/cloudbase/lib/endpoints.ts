/**
 * 设备鉴权端点常量：对外统一挂在 /cloudbase/device 下，动作以点分形式表述。
 * 复用约定：客户端基址为 `/cloudbase/device`，函数内路径为 `/auth.<action>`，与网关透传约定一致。
 * 关键约束：路径字面量即对外契约，变更须同步客户端与文档；前缀端点保留尾部斜杠用于截取。
 */
export const API_PREFIX = '/cloudbase/device'

export const ENDPOINTS = {
    pair: '/auth.pair',
    session: '/auth.session',
    refresh: '/auth.refresh',
    logout: '/auth.logout',
    devices: '/auth.devices',
    devicesPrefix: '/auth.devices/',
} as const
