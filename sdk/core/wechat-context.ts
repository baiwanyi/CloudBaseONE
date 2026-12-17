/**
 * 微信小程序调用上下文读取：从云函数入口 context 解析调用者身份 OPENID / APPID / UNIONID。
 * 复用约定：身份来源复用官方 @cloudbase/js-sdk 的 getCloudbaseContext（合并 process.env 与
 * 入口 context 的 environment/environ），本模块先归一入口 context 再交给官方解析，不自行拼装环境变量逻辑。
 * 关键约束：只读取 WX_OPENID / WX_APPID / WX_UNIONID，不读取密钥类变量、不写日志；
 * 字段缺失或非字符串时返回空串，由业务判定未登录；上下文形状非法或官方解析失败时抛 Error，不透出非 Error 值。
 */
import cloudbase from '@cloudbase/js-sdk'
import { isRecord } from './guards'

/** 微信小程序调用者身份：未注入时各字段为空串 */
export interface WechatMiniContext {
    readonly openId: string
    readonly appId: string
    readonly unionId: string
}

/** 读取字符串字段：非字符串或缺失按空串处理，避免把非预期类型带出 */
function readIdentityField(source: Record<string, unknown>, key: string): string {
    const value = source[key]
    return typeof value === 'string' ? value : ''
}

/** 官方上下文解析需要的标量字段 */
const CONTEXT_SCALAR_FIELDS = [
    'memory_limit_in_mb',
    'time_limit_in_ms',
    'request_id',
    'function_version',
    'function_name',
    'namespace',
    'environ',
] as const

/**
 * 归一云函数 context：只保留官方解析所需字段。
 * 平台新架构的 context.environment 是对象，而官方 parseContext 按 JSON 字符串解析并会抛 INVALID_CONTEXT；
 * 因此对象形态统一 JSON 序列化后再传入，非对象/数组的 context 视为无上下文（回退读进程环境）。
 */
function toSdkContext(context: unknown): Record<string, unknown> | undefined {
    if (!isRecord(context)) return undefined
    const sanitized: Record<string, unknown> = {}
    for (const key of CONTEXT_SCALAR_FIELDS) {
        const value = context[key]
        if (typeof value === 'string' || typeof value === 'number') {
            sanitized[key] = value
        }
    }
    const environment = context['environment']
    if (typeof environment === 'string') {
        sanitized['environment'] = environment
    } else if (isRecord(environment)) {
        sanitized['environment'] = JSON.stringify(environment)
    }
    return Object.keys(sanitized).length > 0 ? sanitized : undefined
}

/**
 * 读取官方 SDK 合并后的完整云函数上下文。
 * 用 Reflect 调用：SDK 的 getCloudbaseContext 声明要求 IContextParam 固定字段，
 * 而平台传入的云函数 context 结构在运行时才确定，避免为凑类型伪造字段。
 */
function readRuntimeContext(context: unknown): Record<string, unknown> {
    const holder: unknown = cloudbase
    if (typeof holder !== 'object' || holder === null) {
        throw new Error('CloudBase SDK 未导出 getCloudbaseContext')
    }
    const getter: unknown = Reflect.get(holder, 'getCloudbaseContext')
    if (typeof getter !== 'function') {
        throw new Error('CloudBase SDK 未导出 getCloudbaseContext')
    }
    const sdkContext = toSdkContext(context)
    let value: unknown
    try {
        value = Reflect.apply(getter, holder, sdkContext === undefined ? [] : [sdkContext])
    } catch (error) {
        // 官方解析失败时抛出的是普通对象（如 INVALID_CONTEXT）；包装为 Error 保留 cause 便于排查
        throw new Error('无法解析云函数调用上下文', { cause: error })
    }
    if (!isRecord(value)) {
        throw new Error('getCloudbaseContext 返回值不合法')
    }
    return value
}

/**
 * 读取当前云函数调用的小程序身份（仅 wx.cloud.callFunction 等注入 WX_* 上下文的调用有效）。
 * @param context 云函数入口的第二个参数（平台传入的 context）
 * @returns 身份字段；平台未注入时各字段为空串
 */
export function getWechatMiniContext(context?: unknown): WechatMiniContext {
    const runtime = readRuntimeContext(context)
    return {
        openId: readIdentityField(runtime, 'WX_OPENID'),
        appId: readIdentityField(runtime, 'WX_APPID'),
        unionId: readIdentityField(runtime, 'WX_UNIONID'),
    }
}
