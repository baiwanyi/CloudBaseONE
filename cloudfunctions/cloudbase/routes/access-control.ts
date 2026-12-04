/**
 * 来源准入管理端点：由服务端 API Key 凭据保护，维护 IP/网段规则与全局开关。
 * 复用约定：动作名复用 lib/routePath 常量，规则读写委托 lib/accessControl，响应统一走 lib/response 包络；
 * 入参用 middleware 的 isRecord 收窄，错误用 device-auth 的 badRequest 归一为 400。
 * 关键约束：规则值必须经 normalizeRuleValue 规范化后才落库，非法值直接拒绝；
 * 本端点不接收令牌、不回显密钥与来源 IP 以外的任何客户端信息，写操作一律幂等。
 */
import type { CloudbaseScope } from '../middleware'
import { DeviceAuthError } from '../../../packages/device-auth/src'
import { isRecord, type DispatchResult } from '../../../packages/runtime/src/middleware'
import {
    deleteAccessRule,
    getAccessConfig,
    listAccessRules,
    normalizeRuleValue,
    setAccessConfig,
    setAccessRule,
    type AccessMode,
} from '../lib/accessControl'
import { okResult, type RoutePayload } from '../lib/response'
import {
    ACCESS_CONTROL_CONFIG_ACTION,
    ACCESS_RULE_LIST_ACTION,
    ACCESS_RULE_REMOVE_ACTION,
    ACCESS_RULE_SET_ACTION,
} from '../lib/routePath'

/** 构造输入错误：管理端点的字段校验失败统一为 400 */
function invalidInput(message: string): DeviceAuthError {
    return new DeviceAuthError({ code: 'BAD_REQUEST', message, kind: 'input' })
}

/** 读取必填字符串字段，缺失或类型错误即拒绝 */
function readRequiredString(event: Record<string, unknown>, key: string): string {
    const value = event[key]
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw invalidInput(`${key} 必须是非空字符串`)
    }
    return value
}

/** 读取可选非负整数：缺省返回 fallback，非法值拒绝 */
function readOptionalPriority(event: Record<string, unknown>): number {
    const value = event['priority']
    if (value === undefined) return 0
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        throw invalidInput('priority 必须是非负整数')
    }
    return value
}

/** 读取可选布尔开关：缺省返回 enabled 默认值 */
function readOptionalBoolean(event: Record<string, unknown>, key: string, fallback: boolean): boolean {
    const value = event[key]
    if (value === undefined) return fallback
    if (typeof value !== 'boolean') {
        throw invalidInput(`${key} 必须是布尔值`)
    }
    return value
}

/** 读取准入模式：仅接受白名单与黑名单两种 */
function readMode(event: Record<string, unknown>): AccessMode {
    const value = event['mode']
    if (value !== 'whitelist' && value !== 'blacklist') {
        throw invalidInput('mode 必须是 whitelist 或 blacklist')
    }
    return value
}

/** 规范化并校验规则值：非法 IP 或 CIDR 直接拒绝 */
function readRuleValue(event: Record<string, unknown>): string {
    const raw = readRequiredString(event, 'value')
    const normalized = normalizeRuleValue(raw)
    if (normalized === null) {
        throw invalidInput('value 必须是合法的 IP 或 IPv4 CIDR')
    }
    return normalized
}

/** 分发来源准入管理动作，调用方已完成 API Key 凭据校验 */
export async function handleAccessControlEvent(
    event: Record<string, unknown>,
    scope: CloudbaseScope,
): Promise<DispatchResult<RoutePayload<unknown>>> {
    if (!isRecord(event)) {
        throw invalidInput('请求必须是对象')
    }
    const action = event['action']
    if (action === ACCESS_RULE_SET_ACTION) {
        const value = readRuleValue(event)
        await setAccessRule(value, readOptionalPriority(event), readOptionalBoolean(event, 'enabled', true))
        return okResult(scope, action, { value })
    }
    if (action === ACCESS_RULE_REMOVE_ACTION) {
        const value = readRuleValue(event)
        const removed = await deleteAccessRule(value)
        return okResult(scope, action, { value, removed })
    }
    if (action === ACCESS_CONTROL_CONFIG_ACTION) {
        const isEnabled = readOptionalBoolean(event, 'enabled', false)
        const mode = readMode(event)
        await setAccessConfig(isEnabled, mode)
        return okResult(scope, action, { enabled: isEnabled, mode })
    }
    if (action === ACCESS_RULE_LIST_ACTION) {
        const [config, rules] = await Promise.all([getAccessConfig(), listAccessRules()])
        return okResult(scope, action, { ...config, rules })
    }
    throw invalidInput('不支持的来源准入动作')
}
