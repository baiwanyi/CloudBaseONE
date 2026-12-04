/**
 * 完成期遥测：结构化日志、审计落库与低频过期清理的统一编排。
 * 复用约定：错误码从响应载荷提取；审计出错了经 runSideEffectSafely 降级，不阻断响应。
 * 关键约束：入口 onCompleted 只调用本模块，不持有日志与审计实现细节；
 * 耗时一律取单调时钟，避免系统时间回拨产生负值。
 */
import { writeAudit } from './audit.service'
import { maybeCleanupExpired } from './cleanup.service'
import { isRawPayload, type WechatPayload } from './response'
import type { WechatScope } from '../middleware'
import { type DispatchResult, runSideEffectSafely, sanitizeText } from '../../../packages/runtime/src/middleware'
import { createConsoleRequestLogger } from '../../../packages/runtime/src/shared/request-log'

/** 完成钩子入参：与 runtime 的 CompletionInput 形状一致 */
export interface CompletionInput {
    readonly scope: WechatScope
    readonly result: DispatchResult<WechatPayload>
    readonly method: string
    readonly path: string
}

/** 请求日志记录器：结构化单行输出，不落请求体与密钥 */
const logRequest = createConsoleRequestLogger('wechat')

/** 从载荷提取日志与审计共用的错误字段，原始响应视为成功 */
function extractErrorCodes(payload: WechatPayload): { errorCode: string | null; errcode: number | null; isOk: boolean } {
    if (isRawPayload(payload)) return { errorCode: null, errcode: null, isOk: true }
    return {
        errorCode: payload.error?.code ?? null,
        errcode: payload.error?.errcode ?? null,
        isOk: payload.ok,
    }
}

/** 执行完成期副作用：日志同步写、审计等待落库、清理不等待 */
export async function runCompletion({ scope, result, method, path }: CompletionInput): Promise<void> {
    maybeCleanupExpired()
    const durationMs = performance.now() - scope.startMono
    const { errorCode, errcode, isOk } = extractErrorCodes(result.payload)
    logRequest({
        requestId: scope.requestId,
        status: result.status,
        ok: isOk,
        durationMs,
        errorCode,
        clientIp: scope.clientIp,
        clientId: scope.keyId,
        action: scope.action,
        method,
        path: sanitizeText(path, 200),
        bodyBytes: scope.bodyBytes,
    })
    await runSideEffectSafely('wechat.audit', async () => {
        await writeAudit({
            requestId: scope.requestId,
            account: scope.account,
            appid: scope.appid,
            capability: scope.capability,
            method,
            path,
            status: result.status,
            errcode,
            durationMs,
            clientIp: scope.clientIp,
            keyId: scope.keyId,
        })
    })
}
