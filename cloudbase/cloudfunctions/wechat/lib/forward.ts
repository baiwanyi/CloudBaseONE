/**
 * 转发层：上游请求构造、重试状态机、送达三态判定、二进制与 multipart 适配、上传校验。
 * 复用约定：URL 只由「配置基址 + 动作表路径 + query 白名单」拼成；统一用 URLSearchParams 处理编码，
 * 顺带让免 token 的 showqrcode 得到正确的 `?ticket=` 形式。
 * 关键约束：非幂等动作只在**确定未送达**时重试一次，超时与连接中断一律不重试（交幂等键兜底）；
 * 上传类动作不重试——45 秒上游超时叠加一次重试会击穿 60 秒函数上限。
 */
import { buildUpstreamUrl } from './actions'
import { getConfig } from './config'
import {
    ALLOWED_UPLOAD_MIME,
    FIRST_BACKOFF_MS,
    JITTER_RATIO,
    MAGIC_NUMBERS,
    SECOND_BACKOFF_MS,
} from './constants'
import { classifyDelivery, classifyErrcode, badRequest, payloadTooLarge, upstreamError } from './errors'
import { MSG } from './messages'
import { getToken, invalidateToken } from './token'
import type { AccountRecord, ActionRule, ForwardOutcome, ProxyRequest, UpstreamResult, UploadPayload } from '../types'

/** 按魔数判定真实 MIME：不命中白名单返回 null */
export function detectUploadMime(bytes: Uint8Array): string | null {
    for (const entry of MAGIC_NUMBERS) {
        if (bytes.length < entry.bytes.length) {
            continue
        }
        let isMatch = true
        for (let index = 0; index < entry.bytes.length; index += 1) {
            if (bytes[index] !== entry.bytes[index]) {
                isMatch = false
                break
            }
        }
        if (isMatch) {
            return entry.mime
        }
    }
    return null
}

/** 解码并校验上传载荷：MIME 白名单 + 魔数一致 + 体积上限，三者缺一不可 */
export function decodeUpload(file: UploadPayload): { bytes: Buffer; mime: string } {
    const config = getConfig()
    if (!ALLOWED_UPLOAD_MIME.has(file.mime)) {
        throw badRequest(MSG.forward.mimeRejected)
    }
    let bytes: Buffer
    try {
        bytes = Buffer.from(file.dataBase64, 'base64')
    } catch (error) {
        if (error instanceof Error) {
            throw badRequest(MSG.forward.badBase64)
        }
        throw error
    }
    if (bytes.length === 0) {
        throw badRequest(MSG.forward.fileEmpty)
    }
    if (bytes.length > config.wechatMaxMediaBytes) {
        throw payloadTooLarge(MSG.forward.fileTooLarge(Math.floor(config.wechatMaxMediaBytes / 1024)))
    }
    const detected = detectUploadMime(bytes)
    if (detected === null) {
        throw badRequest(MSG.forward.magicMismatch)
    }
    if (detected !== file.mime) {
        throw badRequest(MSG.forward.mimeMismatch)
    }
    return { bytes, mime: detected }
}

/** 生成退避时长：基础步长 + ±20% 抖动 */
function backoffMs(attempt: number): number {
    const base = attempt <= 1 ? FIRST_BACKOFF_MS : SECOND_BACKOFF_MS
    const jitter = 1 + (Math.random() * 2 - 1) * JITTER_RATIO
    return Math.round(base * jitter)
}

/** 等待指定毫秒 */
async function sleep(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
        setTimeout(resolve, ms)
    })
}

/** 判断响应是否为 JSON：以 Content-Type 为准，不以动作表的静态标记为准 */
function isJsonContentType(contentType: string): boolean {
    return contentType.includes('json')
}

/** 构造上游请求：GET 不带体，POST 带 JSON 体，上传走 multipart */
function buildRequestInit(action: ActionRule, request: ProxyRequest, timeoutMs: number): RequestInit {
    if (action.upload) {
        if (request.file === null) {
            throw badRequest(MSG.forward.fileRequired)
        }
        const { bytes, mime } = decodeUpload(request.file)
        const form = new FormData()
        form.append('media', new Blob([new Uint8Array(bytes)], { type: mime }), request.file.name)
        // multipart 的 Content-Type 必须由 fetch 自动生成（含 boundary），手工设置会破坏边界
        return { method: 'POST', body: form, signal: AbortSignal.timeout(timeoutMs) }
    }
    if (action.method === 'GET') {
        return { method: 'GET', signal: AbortSignal.timeout(timeoutMs) }
    }
    return {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // 上游部分接口要求请求体是 JSON 对象，缺省时给空对象而不是空串
        body: JSON.stringify(request.body ?? {}),
        signal: AbortSignal.timeout(timeoutMs),
    }
}

/** 从 JSON 响应里取 errcode，缺失视为 0（微信多数成功响应不带 errcode） */
function readErrcode(raw: Record<string, unknown>): number {
    const errcode = raw['errcode']
    return typeof errcode === 'number' ? errcode : 0
}

/** 从 JSON 响应里取 errmsg：仅用于内部判定，绝不透出给客户端 */
function readErrmsg(raw: Record<string, unknown>): string {
    const errmsg = raw['errmsg']
    return typeof errmsg === 'string' ? errmsg : ''
}

/**
 * 调用一次上游。
 * 网络异常也归入返回值（带 delivery 标记），让重试状态机能统一处理；
 * 不在这里抛错，否则「未送达」与「不确定」的区别会在异常转换中丢失。
 */
async function callUpstream(
    action: ActionRule,
    request: ProxyRequest,
    token: string | null,
    timeoutMs: number,
): Promise<UpstreamResult> {
    const url = buildUpstreamUrl(action, token, request.query)
    const requestInit = buildRequestInit(action, request, timeoutMs)

    let response: Response
    try {
        response = await fetch(url, requestInit)
    } catch (error) {
        return {
            ok: false,
            status: 0,
            errcode: null,
            errmsg: '',
            delivery: classifyDelivery(error),
            contentType: '',
            data: null,
            binaryBase64: null,
        }
    }

    const contentType = response.headers.get('content-type') ?? ''
    if (isJsonContentType(contentType)) {
        let payload: unknown
        try {
            payload = await response.json()
        } catch {
            // 声明 JSON 但读不出内容：请求已到上游、结果未知，非幂等动作不得重试
            return {
                ok: false,
                status: response.status,
                errcode: null,
                errmsg: '',
                delivery: 'uncertain',
                contentType,
                data: null,
                binaryBase64: null,
            }
        }
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
            return {
                ok: false,
                status: response.status,
                errcode: null,
                errmsg: '',
                delivery: 'uncertain',
                contentType,
                data: null,
                binaryBase64: null,
            }
        }
        const data = payload as Record<string, unknown>
        const errcode = readErrcode(data)
        return {
            ok: response.ok && errcode === 0,
            status: response.status,
            errcode,
            errmsg: readErrmsg(data),
            delivery: 'delivered',
            contentType,
            data,
            binaryBase64: null,
        }
    }

    // 非 JSON：按二进制处理（二维码图片、图片素材），出错时上游也可能返回 HTML
    let binaryBase64: string | null = null
    if (response.ok) {
        try {
            const buffer = Buffer.from(await response.arrayBuffer())
            binaryBase64 = buffer.toString('base64')
        } catch {
            return {
                ok: false,
                status: response.status,
                errcode: null,
                errmsg: '',
                delivery: 'uncertain',
                contentType,
                data: null,
                binaryBase64: null,
            }
        }
    }
    return {
        ok: response.ok && binaryBase64 !== null,
        status: response.status,
        errcode: null,
        errmsg: '',
        delivery: 'delivered',
        contentType,
        data: null,
        binaryBase64,
    }
}

/**
 * 转发一个动作：含重试状态机。
 * 返回成功结果；失败一律抛 ProxyError（上游业务错误为 HTTP 200 + ok:false）。
 */
export async function forwardRequest(
    action: ActionRule,
    request: ProxyRequest,
    account: AccountRecord,
): Promise<ForwardOutcome> {
    const config = getConfig()
    const timeoutMs = action.timeout === 'upload' ? config.wechatUploadTimeoutMs : config.timeoutMs
    // 上传类不重试：单次 45 秒叠加重试会击穿 60 秒函数上限
    const maxAttempts = action.upload ? 1 : config.maxAttempts

    let token: string | null = null
    let hasRefreshed = false
    if (action.auth === 'token') {
        token = await getToken(account)
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const result = await callUpstream(action, request, token, timeoutMs)
        if (result.ok) {
            return { result, attempts: attempt, tokenRefreshed: hasRefreshed }
        }

        const classification = classifyErrcode(result.errcode, result.delivery)
        // 5xx 表示拿到响应但上游自身故障，按平台抖动处理（仅幂等动作可重试）
        const isRetryable = classification.retryable || result.status >= 500
        if (!isRetryable) {
            throw toUpstreamError(result, classification)
        }
        // 非幂等动作只在确定未送达时重试
        if (!action.idempotent && result.delivery !== 'notDelivered') {
            throw toUpstreamError(result, classification)
        }
        if (attempt === maxAttempts) {
            throw toUpstreamError(result, classification)
        }
        if (classification.refreshToken && result.errcode !== null) {
            await invalidateToken(account.appid)
            token = await getToken(account)
            hasRefreshed = true
        }
        await sleep(backoffMs(attempt))
    }

    throw upstreamError(-1, { retryable: false, refreshToken: false, kind: 'upstream' })
}

/** 把上游失败结果转成 ProxyError */
function toUpstreamError(
    result: UpstreamResult,
    classification: ReturnType<typeof classifyErrcode>,
): Error {
    if (result.errcode === null) {
        return upstreamError(0, classification, MSG.forward.upstreamUnavailable)
    }
    return upstreamError(result.errcode, classification)
}
