/**
 * 配对码签发 Event 路由：只供 cloudbase-cli 登录态远程调用，不暴露 HTTP 网关。
 * 复用约定：签发能力复用统一设备鉴权装配，响应使用 shared/envelope 六字段包络。
 * 关键约束：调用权限由腾讯云账号 + 环境权限在 CLI 调用层完成；本路由不接收任何令牌，
 * 不返回原始异常，不写日志，配对码只返回一次。
 */
import { createRequestId } from '../../../packages/runtime/src/middleware'
import { type Envelope, failEnvelope, okEnvelope } from '../../../packages/runtime/src/shared/envelope'
import { issuePairingCode } from '../lib/deviceAuth'

/** 签发响应 */
type IssuerEnvelope = Envelope<{ code: string; expiresAt: number } | null, string>

/** 收窄设备分组 */
function readGroup(event: Record<string, unknown>): string {
    const group = event['group']
    if (typeof group !== 'string') return 'home'
    return /^[A-Za-z0-9_-]{1,32}$/u.test(group) ? group : 'home'
}

/** 由 Event 调用签发一次性配对码 */
export async function issuePairingCodeEvent(event: Record<string, unknown>): Promise<IssuerEnvelope> {
    const requestId = createRequestId()
    const startedAt = Date.now()
    const meta = { attempts: 0, durationMs: Date.now() - startedAt }
    try {
        const issued = await issuePairingCode(readGroup(event))
        return okEnvelope(requestId, { code: issued.code, expiresAt: issued.expiresAt }, meta, 'pairingCode.issue')
    } catch {
        return failEnvelope(requestId, 'pairingCode.issue', {
            code: 'INTERNAL_ERROR',
            errcode: null,
            message: '配对码签发失败，请稍后重试',
            retryable: false,
        }, meta)
    }
}
