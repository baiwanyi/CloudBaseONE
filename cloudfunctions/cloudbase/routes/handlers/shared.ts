/**
 * 设备端点处理器的共享能力：会话授予响应与 User-Agent 读取。
 * 复用约定：签名头、Bearer 令牌与鉴权结果全部由路由级守卫承担（见 middleware/guards.ts），
 * UA 语法由 middleware 解析并截断；本模块只保留响应组装与只读取值，不编排业务。
 * 关键约束：会话授予响应只输出白名单字段，不回显 refreshHash、设备档案或来源 IP。
 */
import { readUserAgent, type CloudFunctionRequest } from '../../../../packages/runtime/src/middleware'

/** 构造会话授予响应：只输出白名单字段 */
export function grantPayload(
    grant: { sessionToken: string; sessionExpiresIn: number; refreshToken: string; refreshExpiresIn: number },
): Record<string, unknown> {
    return {
        sessionToken: grant.sessionToken,
        sessionExpiresIn: grant.sessionExpiresIn,
        refreshToken: grant.refreshToken,
        refreshExpiresIn: grant.refreshExpiresIn,
    }
}

/** 读取 User-Agent：审计展示用，由中间件裁剪长度 */
export function readRequestUserAgent(request: CloudFunctionRequest): string {
    return readUserAgent(request.headers)
}
