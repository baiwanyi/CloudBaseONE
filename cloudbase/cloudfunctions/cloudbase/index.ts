/**
 * 统一云函数入口：以单一函数承载设备鉴权、配对码签发与云开发信息三类能力。
 * 复用约定：事件形状适配与签发凭据校验由 lib/routePath 承担，HTTP 请求按网关路径交给各路由的
 * createHttpFunction 入口；CLI 登录态的配对码签发走根路径 POST body 的 action；共享层只负责路径判定与
 * 404 兜底，业务不重复在入口。
 * 关键约束：本函数以 Web 形态部署（Event 函数经网关无法透传子路径）；配对码签发仍只由 CLI 登录态
 * 配合服务端凭据保护，不对外暴露独立路径；未知路径统一 404 且经 renderResponse 输出安全响应头。
 */
import { getConfig } from './lib/config'
import { API_PREFIX, isPairingCredentialValid, readHttpPath, readPairingAction, withPath } from './lib/routePath'
import { authHandler } from './routes/auth'
import { infoHandler } from './routes/info'
import { issuePairingCodeEvent } from './routes/pairing'
import type { HttpResponse } from '../../middleware/http/types'
import { createRequestId, renderResponse } from '../../middleware'
import { failEnvelope } from '../../shared/envelope'

/** 设备鉴权路径前缀 */
const DEVICE_AUTH_PATH = `${API_PREFIX}/device`
/** 云开发信息路径 */
const INFO_PATH = `${API_PREFIX}/info`

/** 云函数统一入口：根路径 POST 的配对码签发与 HTTP 多路由分发 */
export async function main(event: unknown): Promise<HttpResponse> {
    const pairingAction = readPairingAction(event)
    if (pairingAction !== null) {
        if (!isPairingCredentialValid(pairingAction['credential'], getConfig().apiKey)) {
            return renderResponse(401, failEnvelope(createRequestId(), null, {
                code: 'AUTH_INVALID',
                errcode: null,
                message: '配对码签发凭据无效',
                retryable: false,
            }, { attempts: 0, durationMs: 0 }))
        }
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
