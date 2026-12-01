/**
 * 统一云函数入口：以单一函数承载设备鉴权、配对码签发与云开发信息三类能力。
 * 复用约定：HTTP 请求按网关路径交给各路由的 createHttpFunction 入口；Event 调用按 action 交给签发路由；
 * 共享层只负责路径判定与 404 兜底，业务逻辑与配置均不复述在入口。
 * 关键约束：配对码签发只接受 CLI 登录态的 Event 调用，不注册 HTTP 网关；未知路径统一 404
 * 且经 renderResponse 输出安全响应头，不回显原始事件、请求头或堆栈。
 */
import { authHandler } from './routes/auth'
import { infoHandler } from './routes/info'
import { issuePairingCodeEvent } from './routes/pairing'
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

/** 判定是否为 CLI 登录态的 Event 调用 */
function isEventCall(event: unknown): event is Record<string, unknown> {
    return isRecord(event) && event['action'] === PAIRING_ACTION
}

/** 读取平台事件路径：只取最末一段查询串，路径归一由各路由工厂负责 */
function readHttpPath(event: unknown): string {
    if (!isRecord(event)) return '/'
    const path = event['path']
    if (typeof path !== 'string') return '/'
    return path.split('?')[0] ?? '/'
}

/** 云函数统一入口：Event 签发与 HTTP 多路由分发 */
export async function main(event: unknown): Promise<unknown> {
    if (isEventCall(event)) {
        return issuePairingCodeEvent(event)
    }
    const path = readHttpPath(event)
    if (path === DEVICE_AUTH_PATH || path.startsWith(`${DEVICE_AUTH_PATH}/`)) {
        return authHandler(event)
    }
    if (path === INFO_PATH || path === '/') {
        return infoHandler(event)
    }
    const requestId = createRequestId()
    return renderResponse(404, failEnvelope(requestId, null, {
        code: 'NOT_FOUND',
        errcode: null,
        message: '路径不存在',
        retryable: false,
    }, { attempts: 0, durationMs: 0 }))
}
