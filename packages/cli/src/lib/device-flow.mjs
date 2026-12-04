/**
 * 设备链路端到端探测：签发配对码 → 配对 → 换会话 → 设备列表 → 续期 → 宽限期重试 → 吊销 → 吊销后校验。
 * 复用约定：只依赖 node:crypto 与 fetch，不引入 SDK；签名规范化串与 packages/device-auth 逐字符一致，
 * 因此本探测通过即等价于客户端 proxySigner 可对接。
 * 关键约束：只输出状态码与错误码，绝不打印配对码、设备凭据、会话令牌明文；
 * 前置依赖步骤（签发、配对、换会话）失败即中止，后续步骤无法独立执行；
 * 结束时自行吊销测试设备，避免留下残留。
 */
import { createHash, createHmac, randomBytes } from 'node:crypto'

/** 签名与配对用的固定常量：与 device-auth 契约保持一致 */
const NONCE_BYTES = 16
const ENVELOPE_FIELDS = ['ok', 'requestId', 'action', 'data', 'error', 'meta']

/** SHA-256 十六进制摘要 */
function sha256Hex(value) {
    return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** HMAC-SHA256 十六进制签名 */
function hmacSha256Hex(secret, value) {
    return createHmac('sha256', secret).update(value, 'utf8').digest('hex')
}

/** 随机十六进制串 */
function randomHex(bytes) {
    return randomBytes(bytes).toString('hex')
}

/** 归一路由基址：去掉尾斜杠并补上 /cloudbase 挂载前缀 */
function normalizeBase(raw) {
    const trimmed = raw.trim().replace(/\/+$/u, '')
    if (trimmed === '') {
        throw new Error('网关基址为空')
    }
    let url
    try {
        url = new URL(trimmed)
    } catch {
        throw new Error('网关基址不是合法 URL')
    }
    const isLocalhost = ['127.0.0.1', 'localhost'].includes(url.hostname)
    if (url.protocol !== 'https:' && !(isLocalhost && url.protocol === 'http:')) {
        throw new Error('网关基址必须使用 https（本地回环地址除外）')
    }
    const base = url.toString().replace(/\/+$/u, '')
    return base.endsWith('/cloudbase') ? base : `${base}/cloudbase`
}

/** 构造签名头：clientId、时间戳、随机 nonce 与请求体摘要逐行拼接后 HMAC */
function buildSignatureHeaders(secret, clientId, rawBody) {
    const timestamp = String(Math.floor(Date.now() / 1000))
    const nonce = randomHex(NONCE_BYTES)
    const canonical = [clientId, timestamp, nonce, sha256Hex(rawBody)].join('\n')
    return {
        'x-wx-client-id': clientId,
        'x-wx-timestamp': timestamp,
        'x-wx-nonce': nonce,
        'x-wx-signature': hmacSha256Hex(secret, canonical),
    }
}

/**
 * 发送请求并尽力解析 JSON。
 * @param {string} base 已归一的路由基址
 * @param {string} method HTTP 方法
 * @param {string} path 相对路径（以 / 开头）
 * @param {{ body?: string, headers?: Record<string, string> }} options 请求体与附加头
 */
async function sendRequest(base, method, path, options = {}) {
    const response = await fetch(`${base}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
        signal: AbortSignal.timeout(15_000),
        ...(options.body === undefined ? {} : { body: options.body }),
    })
    const text = await response.text()
    let payload = null
    try {
        payload = JSON.parse(text)
    } catch {
        payload = null
    }
    const hasEnvelope = payload !== null && typeof payload === 'object'
        && ENVELOPE_FIELDS.every((field) => field in payload)
    return { status: response.status, payload, hasEnvelope }
}

/**
 * 发送带签名的 POST：body 先序列化，再以原始字符串参与签名规范化。
 * @param {string} base 已归一的路由基址
 * @param {string} path 相对路径
 * @param {unknown} body 请求体对象
 * @param {{ clientId: string, clientSecret: string }} credential 设备凭据
 */
async function postSigned(base, path, body, { clientId, clientSecret }) {
    const rawBody = JSON.stringify(body)
    return sendRequest(base, 'POST', path, {
        body: rawBody,
        headers: buildSignatureHeaders(clientSecret, clientId, rawBody),
    })
}

/** 发送带 Bearer 会话的 GET。 */
function getWithBearer(base, path, token) {
    return sendRequest(base, 'GET', path, { headers: { authorization: `Bearer ${token}` } })
}

/** 发送带 Bearer 会话的 DELETE。 */
function deleteWithBearer(base, path, token) {
    return sendRequest(base, 'DELETE', path, { headers: { authorization: `Bearer ${token}` } })
}

/** 单步结果：名称、是否通过、可展示的细节（不含敏感值） */
function summarize(status, payload, extra) {
    const error = payload !== null && typeof payload === 'object' ? payload.error : null
    const code = error !== null && typeof error === 'object'
        ? `code=${String(error.code ?? '-')}`
        : 'code=ok'
    return extra === undefined ? `status=${status} ${code}` : `status=${status} ${code} ${extra}`
}

/**
 * 执行设备链路探测。
 * @param {{ base: string, apiKey: string, group: string, deviceName?: string }} options 探测参数
 * @returns {Promise<{ steps: Array<{ name: string, isOk: boolean, detail: string }>, isAllPassed: boolean }>}
 */
export async function runDeviceFlow({ base, apiKey, group, deviceName = 'cbf-smoke' }) {
    const root = normalizeBase(base)
    const steps = []
    /** 记录单步 */
    const record = (name, isOk, detail) => {
        steps.push({ name, isOk, detail })
    }

    // 1. 签发配对码：根路径 + 服务端凭据
    const issued = await sendRequest(root, 'POST', '/', {
        body: JSON.stringify({ action: 'pairingCode.issue', credential: apiKey, group }),
    })
    const pairingCode = issued.payload?.data?.code
    const hasCode = typeof pairingCode === 'string'
    record('签发配对码', issued.status === 200 && issued.payload?.ok === true && hasCode, summarize(issued.status, issued.payload, `group=${group}`))
    if (!hasCode) {
        return { steps, isAllPassed: false }
    }

    // 2. 配对：拿到设备凭据
    const paired = await sendRequest(root, 'POST', '/device/auth.pair', {
        body: JSON.stringify({ pairingCode, deviceName }),
    })
    const clientId = paired.payload?.data?.clientId
    const clientSecret = paired.payload?.data?.clientSecret
    const hasCredential = typeof clientId === 'string' && typeof clientSecret === 'string'
    record('配对', paired.status === 200 && hasCredential, summarize(paired.status, paired.payload))
    if (!hasCredential) {
        return { steps, isAllPassed: false }
    }

    // 3. 换会话：签名头覆盖原始请求体
    const session = await postSigned(root, '/device/auth.session', {}, { clientId, clientSecret })
    const sessionToken = session.payload?.data?.sessionToken
    const refreshToken = session.payload?.data?.refreshToken
    const hasSession = typeof sessionToken === 'string' && typeof refreshToken === 'string'
    record('换会话', session.status === 200 && hasSession, summarize(session.status, session.payload))
    if (!hasSession) {
        return { steps, isAllPassed: false }
    }

    // 4. 设备列表：验证 Bearer 会话与按设备的会话计数
    const listed = await getWithBearer(root, '/device/auth.devices', sessionToken)
    const devices = Array.isArray(listed.payload?.data?.devices) ? listed.payload.data.devices : []
    const self = devices.find((item) => item.clientId === clientId)
    record('设备列表', listed.status === 200 && self !== undefined,
        summarize(listed.status, listed.payload, `数量=${String(devices.length)} 自身会话数=${String(self?.activeSessions ?? '-')}`))

    // 5. 续期轮换：旧 refreshToken 应被撤销并签出新会话
    const refreshed = await postSigned(root, '/device/auth.refresh', { refreshToken }, { clientId, clientSecret })
    const rotatedSession = refreshed.payload?.data?.sessionToken
    record('续期轮换', refreshed.status === 200 && typeof rotatedSession === 'string', summarize(refreshed.status, refreshed.payload))
    if (typeof rotatedSession !== 'string') {
        // 续期失败即中止，但仍须吊销已配对设备
        const fallbackRevoke = await deleteWithBearer(root, `/device/auth.devices/${encodeURIComponent(clientId)}`, sessionToken)
        record('吊销自身设备', fallbackRevoke.status === 200, summarize(fallbackRevoke.status, fallbackRevoke.payload))
        return { steps, isAllPassed: false }
    }

    // 6. 宽限期内复用旧 refreshToken：按安全重试处理而不是吊销全部会话
    const retried = await postSigned(root, '/device/auth.refresh', { refreshToken }, { clientId, clientSecret })
    record('宽限期内旧令牌重试', retried.status === 200, summarize(retried.status, retried.payload))

    // 7. 轮换后的会话仍然可用
    const afterRotate = await getWithBearer(root, '/device/auth.devices', rotatedSession)
    record('轮换后会话可用', afterRotate.status === 200, summarize(afterRotate.status, afterRotate.payload))

    // 8. 吊销自身设备：验证归属校验与批量吊销
    const revoked = await deleteWithBearer(root, `/device/auth.devices/${encodeURIComponent(clientId)}`, rotatedSession)
    record('吊销自身设备', revoked.status === 200, summarize(revoked.status, revoked.payload))

    // 9. 吊销后会话立即失效
    const afterRevoke = await getWithBearer(root, '/device/auth.devices', rotatedSession)
    record('吊销后会话失效', afterRevoke.status === 401, summarize(afterRevoke.status, afterRevoke.payload))

    return { steps, isAllPassed: steps.every((step) => step.isOk) }
}
