/**
 * 路由汇总：把管理面、回调面与九组能力端点组装为一张路由表。
 * 复用约定：各分组文件只导出 RouteDefinition 数组，本文件只做拼接与顺序声明。
 * 关键约束：静态路径与动态段的匹配由路由表按「静态优先」处理，注册顺序不影响语义；
 * 回调面不与管理面共享守卫，避免浏览器预检与 XML 请求被 JSON 校验拦截。
 */
import { adminAccountRoutes } from './admin-accounts'
import { adminAuditRoutes } from './admin-audit'
import { adminEventRoutes } from './admin-events'
import { adminReplyRoutes } from './admin-replies'
import { adminTokenRoutes } from './admin-tokens'
import { callbackRoutes } from './callback'
import { commentRoutes } from './comment'
import { datacubeRoutes } from './datacube'
import { healthRoutes } from './health'
import { materialRoutes } from './material'
import { menuRoutes } from './menu'
import { messageRoutes } from './message'
import { miscRoutes } from './misc'
import { proxyCallRoutes } from './proxy-call'
import { proxyDeviceRoutes } from './proxy-device'
import { publishRoutes } from './publish'
import { userRoutes } from './user'
import type { WechatRoute } from './shared'

/** 全部路由：管理面 → 回调面 → 代理面 */
export const routes: readonly WechatRoute[] = [
    ...healthRoutes,
    ...adminAccountRoutes,
    ...adminTokenRoutes,
    ...adminReplyRoutes,
    ...adminEventRoutes,
    ...adminAuditRoutes,
    ...callbackRoutes,
    ...proxyCallRoutes,
    ...proxyDeviceRoutes,
    ...menuRoutes,
    ...messageRoutes,
    ...materialRoutes,
    ...commentRoutes,
    ...publishRoutes,
    ...userRoutes,
    ...datacubeRoutes,
    ...miscRoutes,
]
