/**
 * 公众号函数中间件出口：作用域、渲染与路由守卫统一从此导入。
 * 复用约定：业务路由只声明守卫组合，不直接引用 context 内部字段或渲染细节。
 * 关键约束：本模块不读 process.env（配置一律经 lib/config），不写数据库。
 */
export { type AuthMode, createWechatScope, type WechatScope } from './context'
export {
    createAccountGuard,
    createAdminGuard,
    createAdminRateGuard,
    createCallbackRateGuard,
    createCidrGuard,
    createJsonGuard,
} from './guards'
export { renderWechatResponse } from './render'
