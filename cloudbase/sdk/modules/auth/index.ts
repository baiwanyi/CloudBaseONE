/**
 * 认证模块统一出口：客户端认证与服务端用户管理。
 * 复用约定：两者均由 CloudBaseApp.getAuth 获取 auth 实例，调用方按运行环境选择。
 * 关键约束：客户端方法运行在用户侧，服务端管理方法仅可在云函数/服务端使用。
 */
export { AuthClient } from './client'
export type { AuthSessionState, AuthUserState } from './client'
export { AuthAdmin } from './admin'
