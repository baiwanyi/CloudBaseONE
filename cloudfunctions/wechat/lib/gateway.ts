/**
 * 能力网关：把账号、令牌、能力声明与微信客户端编排为一次代理调用。
 * 复用约定：能力表与客户端来自 wechat-mp；令牌刷新与失效重试委托 token.service。
 * 关键约束：调用方只能指定已登记能力与参数，不能指定 URL、账号凭据或令牌；
 * 令牌失效时最多强制刷新并重放一次，避免无限重试放大上游压力。
 */
import { TOKEN_KINDS } from './constants'
import { MESSAGES } from './messages'
import { okResult, rawResult, WechatRequestError, type TimedScope, type WechatPayload } from './response'
import { expireToken, getAccessToken, getWechatClient, shouldRefreshToken } from './token.service'
import type { DispatchResult } from '../../../packages/runtime/src/middleware'
import type { AccountRecord } from './account.service'
import { type CapabilityName, getCapability, type WechatCallResult, type WechatUploadPart } from '../../../packages/wechat-mp/src'

/** 代理调用入参：账号已解析、参数已校验 */
export interface CapabilityInvocation {
    readonly account: AccountRecord
    readonly capability: CapabilityName
    readonly params: Record<string, unknown>
    readonly upload?: WechatUploadPart
    /** 调用方是否要求直接返回二进制 */
    readonly rawRequested: boolean
}

/** 执行一次能力调用：自动注入令牌、处理失效重试并按需返回原始内容 */
export async function invokeCapability(
    scope: TimedScope,
    invocation: CapabilityInvocation,
): Promise<DispatchResult<WechatPayload>> {
    const spec = getCapability(invocation.capability)
    if (spec === null) {
        throw new WechatRequestError(400, 'CAPABILITY_UNKNOWN', MESSAGES.capabilityUnknown)
    }
    // 凭据类能力只允许 token.service 内部调用；代理面不得把长期凭据回给调用方
    if (spec.credential === true) {
        throw new WechatRequestError(403, 'CAPABILITY_FORBIDDEN', MESSAGES.capabilityForbidden)
    }
    const client = getWechatClient()
    const call = async (accessToken: string | null): Promise<WechatCallResult> => client.call({
        capability: invocation.capability,
        accessToken,
        params: invocation.params,
        ...(invocation.upload === undefined ? {} : { upload: invocation.upload }),
    })

    let accessToken: string | null = null
    if (spec.requiresToken) accessToken = await getAccessToken(invocation.account)
    let result
    try {
        result = await call(accessToken)
    } catch (error) {
        if (!spec.requiresToken || !shouldRefreshToken(error)) throw error
        await expireToken(invocation.account, TOKEN_KINDS.accessToken)
        accessToken = await getAccessToken(invocation.account, { force: true })
        result = await call(accessToken)
    }

    if (result.raw !== null) {
        const contentType = result.contentType ?? 'application/octet-stream'
        if (!invocation.rawRequested) {
            return okResult(scope, { contentType, size: result.raw.byteLength }, scope.action)
        }
        return rawResult(200, Buffer.from(result.raw).toString('base64'), contentType, { isBase64Encoded: true })
    }
    return okResult(scope, result.payload ?? {}, scope.action)
}
