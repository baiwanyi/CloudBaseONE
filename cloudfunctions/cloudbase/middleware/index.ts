/**
 * 云函数中间件出口：作用域工厂、全局管道与声明式路由守卫统一从这里取用。
 * 复用约定：入口只声明 middlewares 与路由级 guards，具体实现留在本目录；
 * 管道中间件实现 runtime 的 PipelineMiddleware，守卫实现 HttpGuard，职责不交叉。
 * 关键约束：本目录不读取环境变量（配置经 lib/config 注入），不实现业务算法，
 * 不反向依赖 routes/；守卫抛错由入口的错误归一统一映射为包络。
 */
export { type CloudbaseScope, createCloudbaseScope } from './context'
export {
    createAccessControlGuard,
    createInfoSessionGuard,
    createMethodGuard,
    createSessionGuard,
    createSignatureGuard,
    requireSessionAuth,
    requireSignatureAuth,
} from './guards'
export { resolveScopeClientIp } from './pipeline'
