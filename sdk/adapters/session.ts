/**
 * 认证会话薄适配：官方 snake_case 与框架 camelCase 双向转换。
 * 复用约定：纯函数，消费端在调用官方 auth API 前后按需使用，不引入服务门面。
 * 关键约束：原字段一并保留，只补别名不删除；非记录输入返回空对象。
 */
import { isRecord } from '../core'

/** 官方 v3 会话形状 */
interface OfficialSession {
    access_token?: string
    refresh_token?: string
    expires_in?: number
    [key: string]: unknown
}

/** 框架会话形状 */
interface FrameworkSession {
    accessToken?: string
    refreshToken?: string
    expiresIn?: number
    [key: string]: unknown
}

/** 把官方会话字段转换为框架 camelCase 形状 */
export function adaptSession(session: unknown): FrameworkSession {
    if (!isRecord(session)) return {}
    const official = session as OfficialSession
    const accessToken = official.access_token ?? session['accessToken']
    const refreshToken = official.refresh_token ?? session['refreshToken']
    const expiresIn = official.expires_in ?? session['expiresIn']
    return {
        ...session,
        ...(typeof accessToken === 'string' ? { accessToken } : {}),
        ...(typeof refreshToken === 'string' ? { refreshToken } : {}),
        ...(typeof expiresIn === 'number' ? { expiresIn } : {}),
    }
}

/** 把框架会话的 camelCase 字段转换回官方 setSession 需要的形状 */
export function toOfficialSession(session: unknown): OfficialSession {
    if (!isRecord(session)) return {}
    const framework = session as FrameworkSession
    const accessToken = framework.accessToken ?? session['access_token']
    const refreshToken = framework.refreshToken ?? session['refresh_token']
    return {
        ...session,
        ...(typeof accessToken === 'string' ? { access_token: accessToken } : {}),
        ...(typeof refreshToken === 'string' ? { refresh_token: refreshToken } : {}),
    }
}
