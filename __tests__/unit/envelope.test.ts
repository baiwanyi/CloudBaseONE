/**
 * 响应包络单元测试：5.1.4「必测分支」中不依赖数据库的部分，以及六字段恒定与响应头齐全。
 * 复用约定：所有分支必须经 `renderResponse` 单一出口返回同构 JSON，客户端只读 `ok` 分支，
 * 不依赖 HTTP 状态码做业务判断。
 * 关键约束：`requestId` 在解析 body 之前生成，请求非法时也必须存在；`meta` 的 attempts 与
 * durationMs 恒定出现。
 */
import { beforeAll, describe, expect, it } from 'vitest'
import type { ProxyResponse } from '../../cloudfunctions/wechat/types'
import type { HttpResponse } from '../../packages/runtime/src/middleware'
import { main as healthMain } from '../../cloudfunctions/health/index'
import { main } from '../../cloudfunctions/wechat/index'
import { resetConfigCache } from '../../cloudfunctions/wechat/lib/config'
import { digestPrefix, issueInternalTicket, renderResponse, sha256Hex } from '../../packages/runtime/src/middleware'

/** 包络的六个字段，任何分支都必须齐全 */
const ENVELOPE_KEYS = ['action', 'data', 'error', 'meta', 'ok', 'requestId']

/** 校验包络结构并返回解析后的对象 */
function parseEnvelope(response: HttpResponse, expectedStatus: number): ProxyResponse {
    expect(response.statusCode).toBe(expectedStatus)
    expect(response.headers['Content-Type']).toBe('application/json; charset=utf-8')
    const payload = JSON.parse(response.body) as ProxyResponse
    expect(Object.keys(payload).sort()).toEqual(ENVELOPE_KEYS)
    expect(typeof payload.requestId).toBe('string')
    expect(payload.requestId.length).toBeGreaterThan(0)
    expect(typeof payload.meta.attempts).toBe('number')
    expect(typeof payload.meta.durationMs).toBe('number')
    if (payload.ok) {
        expect(payload.error).toBeNull()
    } else {
        expect(payload.data).toBeNull()
        expect(payload.error).not.toBeNull()
        expect(payload.error?.message.length).toBeGreaterThan(0)
    }
    return payload
}

beforeAll(() => {
    process.env['CLOUDBASE_ENV_ID'] = 'test-env'
    process.env['CLOUDBASE_MASTER_KEY'] = Buffer.alloc(32, 7).toString('base64')
    process.env['CLOUDBASE_MAX_BODY_BYTES'] = '1024'
    resetConfigCache()
})

/** 构造带有效内部票据的 invoke 请求：验票通过后才进入业务分支 */
function invokeWithTicket(action: string, payload: Record<string, unknown>): Promise<HttpResponse> {
    const account = 'zhai-main'
    const rawBody = JSON.stringify({ account, action, ...payload })
    const secret = process.env['CLOUDBASE_INTERNAL_SECRET'] ?? ''
    const ticket = issueInternalTicket(
        { secret, ttlMs: 30_000, issuer: 'cloudbase', audience: 'wechat' },
        {
            clientId: 'test-client',
            action,
            account,
            bodyDigest: digestPrefix(sha256Hex(rawBody)),
            clientIp: null,
        },
    )
    return main({
        httpMethod: 'POST',
        path: '/v1/invoke',
        headers: { 'x-wx-internal-ticket': ticket.token },
        body: rawBody,
    })
}

describe('响应头', () => {
    it('六项安全头齐全', () => {
        const response = renderResponse(200, {
            ok: true,
            requestId: 'x',
            action: null,
            data: {},
            error: null,
            meta: { attempts: 0, durationMs: 1 },
        })
        expect(response.headers['X-Content-Type-Options']).toBe('nosniff')
        expect(response.headers['X-Frame-Options']).toBe('DENY')
        expect(response.headers['Referrer-Policy']).toBe('no-referrer')
        expect(response.headers['Cache-Control']).toBe('no-store')
        expect(response.headers['Content-Security-Policy']).toBe("default-src 'none'")
        expect(response.isBase64Encoded).toBe(false)
    })
})

describe('序列化失败兜底', () => {
    it('循环引用时仍返回六字段中文包络', () => {
        const circular: Record<string, unknown> = { requestId: 'req-fallback' }
        circular['self'] = circular
        const response = renderResponse(200, circular)
        const payload = JSON.parse(response.body) as ProxyResponse
        expect(Object.keys(payload).sort()).toEqual(ENVELOPE_KEYS)
        expect(payload.requestId).toBe('req-fallback')
        expect(payload.error?.code).toBe('INTERNAL_ERROR')
        expect(payload.error?.message).toContain('响应序列化失败')
        expect(payload.error?.message ?? '').not.toMatch(/[A-Za-z]/)
    })

    it('payload 不含请求标识时 requestId 为空串但字段齐全', () => {
        const circular: Record<string, unknown> = {}
        circular['self'] = circular
        const payload = JSON.parse(renderResponse(500, circular).body) as ProxyResponse
        expect(Object.keys(payload).sort()).toEqual(ENVELOPE_KEYS)
        expect(payload.requestId).toBe('')
    })

    it('兜底响应仍带安全头与额外头', () => {
        const circular: Record<string, unknown> = {}
        circular['self'] = circular
        const response = renderResponse(500, circular, { 'Retry-After': '5' })
        expect(response.headers['Content-Type']).toBe('application/json; charset=utf-8')
        expect(response.headers['X-Content-Type-Options']).toBe('nosniff')
        expect(response.headers['Retry-After']).toBe('5')
    })
})

describe('必测分支（不依赖数据库部分）', () => {
    it('404 路径不存在', async () => {
        const response = await main({ httpMethod: 'GET', path: '/v1/unknown' })
        const payload = parseEnvelope(response, 404)
        expect(payload.ok).toBe(false)
        expect(payload.error?.code).toBe('NOT_FOUND')
    })

    it('404 业务入口之外的动作自省路径也走同一出口', async () => {
        const response = await main({ httpMethod: 'POST', path: '/v1/nope' })
        expect(parseEnvelope(response, 404).error?.code).toBe('NOT_FOUND')
    })

    it('405 方法不允许', async () => {
        const response = await main({ httpMethod: 'GET', path: '/v1/invoke' })
        const payload = parseEnvelope(response, 405)
        expect(payload.error?.code).toBe('METHOD_NOT_ALLOWED')
    })

    it('400 body 非法 JSON', async () => {
        const response = await main({ httpMethod: 'POST', path: '/v1/invoke', body: '{bad' })
        const payload = parseEnvelope(response, 400)
        expect(payload.error?.code).toBe('BAD_REQUEST')
    })

    it('400 动作未登记', async () => {
        const payload = parseEnvelope(await invokeWithTicket('draft.get', {}), 404)
        expect(payload.error?.code).toBe('ACTION_UNKNOWN')
    })

    it('400 客户端自带 access_token 被拒', async () => {
        const response = await main({
            httpMethod: 'POST',
            path: '/v1/invoke',
            body: JSON.stringify({
                account: 'zhai-main',
                action: 'menu.get',
                query: { access_token: 'EVIL' },
            }),
        })
        const payload = parseEnvelope(response, 400)
        expect(payload.error?.code).toBe('BAD_REQUEST')
    })

    it('413 请求体超限', async () => {
        const response = await main({
            httpMethod: 'POST',
            path: '/v1/invoke',
            body: JSON.stringify({ account: 'zhai-main', action: 'menu.get', padding: 'x'.repeat(4096) }),
        })
        const payload = parseEnvelope(response, 413)
        expect(payload.error?.code).toBe('PAYLOAD_TOO_LARGE')
    })

    it('401 缺凭据', async () => {
        const response = await main({
            httpMethod: 'POST',
            path: '/v1/invoke',
            body: JSON.stringify({ account: 'zhai-main', action: 'menu.get' }),
        })
        const payload = parseEnvelope(response, 401)
        expect(payload.error?.code).toBe('AUTH_INVALID')
    })

    it('401 票据声明的原 IP 与传递头不一致', async () => {
        const account = 'zhai-main'
        const action = 'menu.get'
        const rawBody = JSON.stringify({ account, action })
        const secret = process.env['CLOUDBASE_INTERNAL_SECRET'] ?? ''
        const ticket = issueInternalTicket(
            { secret, ttlMs: 30_000, issuer: 'cloudbase', audience: 'wechat' },
            {
                clientId: 'test-client',
                action,
                account,
                bodyDigest: digestPrefix(sha256Hex(rawBody)),
                clientIp: '10.0.0.1',
            },
        )
        const response = await main({
            httpMethod: 'POST',
            path: '/v1/invoke',
            headers: { 'x-wx-internal-ticket': ticket.token, 'x-wx-client-ip': '10.0.0.2' },
            body: rawBody,
        })
        const payload = parseEnvelope(response, 401)
        expect(payload.error?.code).toBe('AUTH_INVALID')
    })

    it('500 存储不可用时统一为 INTERNAL_ERROR', async () => {
        const payload = parseEnvelope(await invokeWithTicket('menu.get', {}), 500)
        expect(payload.error?.code).toBe('INTERNAL_ERROR')
    })

    it('400 嵌套层级超限被拒', async () => {
        let nested: Record<string, unknown> = { leaf: 1 }
        for (let depth = 0; depth < 12; depth += 1) {
            nested = { child: nested }
        }
        const response = await main({
            httpMethod: 'POST',
            path: '/v1/invoke',
            body: JSON.stringify({ account: 'zhai-main', action: 'menu.get', body: nested }),
        })
        const payload = parseEnvelope(response, 400)
        expect(payload.error?.code).toBe('BAD_REQUEST')
    })
})

describe('健康检查', () => {
    it('返回存活信息与契约版本，且不回显密钥', async () => {
        const response = await healthMain({ httpMethod: 'GET', path: '/health' })
        const payload = parseEnvelope(response, 200)
        expect(payload.ok).toBe(true)
        expect(payload.action).toBeNull()
        expect(payload.data?.['apiVersion']).toBe('v1')
        expect(typeof payload.data?.['serverTime']).toBe('number')
        expect(typeof payload.data?.['windowSeconds']).toBe('number')
        expect(payload.data?.['actionCount']).toBe(57)
        expect(response.body).not.toContain('CLOUDBASE_MASTER_KEY')
        expect(response.body).not.toContain('test-env')
    })
})
