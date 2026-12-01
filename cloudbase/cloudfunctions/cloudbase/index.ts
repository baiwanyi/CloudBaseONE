/**
 * 统一云函数入口：以单一函数承载设备鉴权、配对码签发与云开发信息三类能力。
 * 复用约定：HTTP 请求按网关路径交给各路由的 createHttpFunction 入口；CLI 登录态的配对码签发
 * 走根路径 POST body 的 action；共享层只负责路径判定与 404 兜底，业务不重复在入口。
 * 关键约束：本函数以 Web 形态部署（Event 函数经网关无法透传子路径）；配对码签发仍只由 CLI
 * 登录态保护，不对外暴露独立路径；未知路径统一 404 且经 renderResponse 输出安全响应头。
 */
import { authHandler } from './routes/auth'
import { infoHandler } from './routes/info'
import { issuePairingCodeEvent } from './routes/pairing'
import type { HttpResponse } from '../../middleware/http/types'
import { createRequestId, isRecord, renderResponse } from '../../middleware'
import { failEnvelope } from '../../shared/envelope'

/** 配对码签发的 Event 动作名 */
const PAIRING_ACTION = 'pairingCode.issue'
/** 统一网关别名 */
const API_PREFIX = '/cloudbase'
/** 设备鉴权路径前缀 */
const DEVICE_AUTH_PATH = `${API_PREFIX}/device`
/** 云开发信息路径 */
const INFO_PATH = `${API_PREFIX}/info`

/** 读取平台事件路径：Web 函数网关已剥掉 /cloudbase 前缀，按挂载别名补回后再分发 */
function readHttpPath(event: unknown): string {
    if (!isRecord(event)) return '/'
    const path = event['path']
    if (typeof path !== 'string') return '/'
    const normalized = path.split('?')[0] ?? '/'
    if (normalized === '/device' || normalized.startsWith('/device/') || normalized === '/info') {
        return `${API_PREFIX}${normalized}`
    }
    return normalized
}

/** 从 HTTP body 里读取配对码签发动作：CLI fn invoke 的 params 会作为根路径 POST 的 body 到达 */
function readPairingAction(event: unknown): Record<string, unknown> | null {
    if (!isRecord(event)) return null
    if (event['action'] === PAIRING_ACTION) return event
    const rawBody = event['body']
    if (typeof rawBody !== 'string' || rawBody.length === 0) return null
    try {
        const parsed: unknown = JSON.parse(rawBody)
        return isRecord(parsed) && parsed['action'] === PAIRING_ACTION ? parsed : null
    } catch {
        return null
    }
}

/** 把补全后的路径写回事件：路由工厂从事件里读 path，不能直接丢弃入口的补前缀结果 */
function withPath(event: unknown, path: string): unknown {
    return isRecord(event) ? { ...event, path } : event
}

/** 云函数统一入口：根路径 POST 的配对码签发与 HTTP 多路由分发 */
export async function main(event: unknown): Promise<HttpResponse> {
    const pairingAction = readPairingAction(event)
    if (pairingAction !== null) {
        const envelope = await issuePairingCodeEvent(pairingAction)
        return renderResponse(envelope.ok ? 200 : 500, envelope)
    }
    const path = readHttpPath(event)
    const routedEvent = withPath(event, path)
    if (path === DEVICE_AUTH_PATH || path.startsWith(`${DEVICE_AUTH_PATH}/`)) {
        return authHandler(routedEvent)
    }
    if (path === INFO_PATH || path === '/') {
        return infoHandler(routedEvent)
    }
    const requestId = createRequestId()
    return renderResponse(404, failEnvelope(requestId, null, {
        code: 'NOT_FOUND',
        errcode: null,
        message: '路径不存在',
        retryable: false,
    }, { attempts: 0, durationMs: 0 }))
}
