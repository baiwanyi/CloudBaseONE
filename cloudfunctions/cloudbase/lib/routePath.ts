/**
 * 统一入口的事件适配：网关路径前缀补全、CLI 配对码动作识别、签发凭据校验与路径回写。
 * 复用约定：事件形状判定复用 middleware 的 isRecord；凭据比较用 node:crypto 的常量时间实现；
 * 本模块只输出判定结果与规范化事件，不做业务分发或响应渲染。
 * 关键约束：配对码动作的识别与凭据校验必须成对执行，任何一步失败都不得进入签发；
 * 网关可能剥掉 /cloudbase 前缀，回写前须补回；挂载路径本身不带尾斜杠时也须补成 /cloudbase/，
 * 否则框架只剥 `${prefix}/` 的规则会把根路径留给路由表，配对码签发落到 404。
 */
import { timingSafeEqual } from 'node:crypto'
import { isRecord } from '../../../packages/runtime/src/middleware'

/** 配对码签发的 Event 动作名 */
export const PAIRING_ACTION = 'pairingCode.issue'

/** 来源准入规则新增或更新的动作名 */
export const ACCESS_RULE_SET_ACTION = 'accessRule.set'
/** 来源准入规则删除的动作名 */
export const ACCESS_RULE_REMOVE_ACTION = 'accessRule.remove'
/** 来源准入配置切换的动作名 */
export const ACCESS_CONTROL_CONFIG_ACTION = 'accessControl.config'
/** 来源准入规则与配置查询的动作名 */
export const ACCESS_RULE_LIST_ACTION = 'accessRule.list'

/** 平台集合初始化的 Event 动作名 */
export const PLATFORM_INIT_ACTION = 'platform.init'

/** 统一网关别名 */
export const API_PREFIX = '/cloudbase'

/** 读取平台事件路径：网关已剥掉 /cloudbase 前缀时按挂载别名补回 */
export function readHttpPath(event: unknown): string {
    if (!isRecord(event)) return '/'
    const path = event['path']
    if (typeof path !== 'string') return '/'
    const normalized = path.split('?')[0] ?? '/'
    if (normalized === API_PREFIX) {
        return `${API_PREFIX}/`
    }
    if (normalized === '/device' || normalized.startsWith('/device/') || normalized === '/info') {
        return `${API_PREFIX}${normalized}`
    }
    return normalized
}

/** 从 HTTP body 或 Event 顶层读取带凭据的动作 */
export function readCredentialAction(event: unknown): Record<string, unknown> | null {
    if (!isRecord(event)) return null
    const rawBody = event['body']
    if (typeof rawBody === 'string' && rawBody.length > 0) {
        try {
            const parsed: unknown = JSON.parse(rawBody)
            return isRecord(parsed) && typeof parsed['action'] === 'string' ? parsed : null
        } catch {
            return null
        }
    }
    return typeof event['action'] === 'string' ? event : null
}

/** 校验签发凭据：缺失或服务端未配置时一律拒绝，比较过程为常量时间 */
export function isPairingCredentialValid(provided: unknown, expected: string | null): boolean {
    if (typeof provided !== 'string' || expected === null) return false
    const actual = Buffer.from(provided, 'utf8')
    const wanted = Buffer.from(expected, 'utf8')
    return actual.length === wanted.length && timingSafeEqual(actual, wanted)
}

/** 把补全后的路径写回事件：路由工厂从事件里读 path */
export function withPath(event: unknown, path: string): unknown {
    return isRecord(event) ? { ...event, path } : event
}
