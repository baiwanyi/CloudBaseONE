/**
 * 实时数据推送类型契约：变更载荷、监听选项与监听器接口。
 * 复用约定：本模块仅导出类型，实际监听能力由 DatabaseService 的 watch 方法提供。
 * 关键约束：监听器必须提供 close 方法以释放长连接，调用方负责在卸载时关闭。
 */
export type { RealtimeChange, RealtimeListener, RealtimeWatchOptions } from '../types'
