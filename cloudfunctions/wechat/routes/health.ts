/**
 * 健康检查路由：报告配置就绪度与账号数量，不依赖鉴权。
 * 复用约定：配置读取经 lib/config，账号计数经 store；响应由 lib/response 构造。
 * 关键约束：配置缺失仍返回 200；数据库不可用时账号计数为 null，不把异常抛给调用方；
 * 只回显计数与就绪标志，绝不回显环境 ID、密钥或账号标识。
 */
import { type WechatRoute } from './shared'
import type { DispatchResult } from '../../../packages/runtime/src/middleware'
import { getConfig } from '../lib/config'
import { WECHAT_COLLECTIONS } from '../lib/constants'
import { okResult, type WechatPayload } from '../lib/response'
import { getStore } from '../lib/store'

/** 判断配置是否就绪：只返回布尔值，不回显缺失项 */
function isConfigReady(): boolean {
    try {
        getConfig()
        return true
    } catch {
        return false
    }
}

/** 统计账号数量：数据库不可用时返回 null */
async function countAccounts(): Promise<number | null> {
    try {
        return await getStore().countDocs(WECHAT_COLLECTIONS.accounts, {})
    } catch {
        return null
    }
}

/** 健康检查：GET /wechat/health */
export const healthRoutes: readonly WechatRoute[] = [
    {
        method: 'GET',
        path: '/health',
        handler: async (ctx): Promise<DispatchResult<WechatPayload>> => okResult(ctx.scope, {
            serverTime: Date.now(),
            configReady: isConfigReady(),
            accountCount: await countAccounts(),
        }, 'wechat/health'),
    },
]
