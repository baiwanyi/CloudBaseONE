/**
 * 云函数入口契约测试：路由级守卫的判定顺序、action 归属与 requestId 来源。
 * 复用约定：直接调用 cloudbase 的 main 入口，所有用例都在方法断言或凭据语法校验阶段短路，
 * 不连接数据库、不访问上游；测试环境变量由 setup-env 注入。
 * 关键约束：设备端点方法不符时 action 必须为 device.auth/unknown；/info 的 405 必须先于鉴权，
 * 且 action 保持 cloudbase/info；签发动作凭据错误时 action 为 null；
 * 所有响应的 requestId 必须由请求作用域生成（8 位十六进制）。
 */
import { describe, expect, it } from 'vitest'
import { main } from '../../cloudfunctions/cloudbase/index'
import type { HttpResponse } from '../../packages/runtime/src/middleware'

/** 六字段包络的读取形状：测试只需判定 action / error / requestId */
interface EnvelopeShape {
    readonly ok: boolean
    readonly requestId: string
    readonly action: string | null
    readonly error: { readonly code: string; readonly message: string } | null
}

/** 解析响应体为包络形状 */
function readEnvelope(response: HttpResponse): EnvelopeShape {
    return JSON.parse(response.body) as EnvelopeShape
}

describe('设备端点方法白名单', () => {
    it('GET 调用配对端点返回 405，action 保持未识别值', async () => {
        const response = await main({
            httpMethod: 'GET',
            path: '/cloudbase/device/auth.pair',
            headers: {},
            requestContext: { sourceIp: '1.2.3.4' },
        })
        const envelope = readEnvelope(response)

        expect(response.statusCode).toBe(405)
        expect(envelope.action).toBe('device.auth/unknown')
        expect(envelope.error?.code).toBe('METHOD_NOT_ALLOWED')
    })

    it('GET 通过方法白名单后进入会话守卫，缺 Bearer 返回 401', async () => {
        const response = await main({
            httpMethod: 'GET',
            path: '/cloudbase/device/auth.devices',
            headers: {},
            requestContext: { sourceIp: '1.2.3.4' },
        })
        const envelope = readEnvelope(response)

        expect(response.statusCode).toBe(401)
        expect(envelope.action).toBe('device.auth/devices')
        expect(envelope.error?.code).toBe('AUTH_INVALID')
    })

    it('POST 调用只读设备列表端点同样在守卫阶段被拒', async () => {
        const response = await main({
            httpMethod: 'POST',
            path: '/cloudbase/device/auth.devices',
            headers: {},
            requestContext: { sourceIp: '1.2.3.4' },
        })
        const envelope = readEnvelope(response)

        expect(response.statusCode).toBe(405)
        expect(envelope.action).toBe('device.auth/unknown')
        expect(envelope.error?.code).toBe('METHOD_NOT_ALLOWED')
    })
})

describe('云开发信息端点判定顺序', () => {
    it('POST 调用在鉴权之前返回 405，action 为 cloudbase/info', async () => {
        const response = await main({ httpMethod: 'POST', path: '/cloudbase/info', headers: {} })
        const envelope = readEnvelope(response)

        expect(response.statusCode).toBe(405)
        expect(envelope.action).toBe('cloudbase/info')
        expect(envelope.error?.message).toBe('该路径只接受 GET')
    })

    it('GET 且缺少 Bearer 时返回 401', async () => {
        const response = await main({ httpMethod: 'GET', path: '/cloudbase/info', headers: {} })
        const envelope = readEnvelope(response)

        expect(response.statusCode).toBe(401)
        expect(envelope.action).toBe('cloudbase/info')
        expect(envelope.error?.code).toBe('AUTH_INVALID')
        expect(envelope.error?.message).toBe('缺少或错误的会话凭据')
    })

    it('根路径无签发动作时复用信息端点，同样返回 401', async () => {
        const response = await main({ httpMethod: 'GET', path: '/cloudbase', headers: {} })
        const envelope = readEnvelope(response)

        expect(response.statusCode).toBe(401)
        expect(envelope.action).toBe('cloudbase/info')
    })
})

describe('配对码签发凭据', () => {
    it('凭据错误时返回 401 且 action 为 null', async () => {
        const response = await main({
            httpMethod: 'POST',
            path: '/cloudbase',
            headers: {},
            body: JSON.stringify({ action: 'pairingCode.issue', credential: 'wrong', group: 'home' }),
        })
        const envelope = readEnvelope(response)

        expect(response.statusCode).toBe(401)
        expect(envelope.action).toBeNull()
        expect(envelope.error?.message).toBe('服务端凭据无效')
    })

    it('GET 携带签发动作时按方法白名单拒绝', async () => {
        const response = await main({
            httpMethod: 'GET',
            path: '/cloudbase',
            headers: {},
            body: JSON.stringify({ action: 'pairingCode.issue', credential: 'wrong', group: 'home' }),
        })
        const envelope = readEnvelope(response)

        expect(response.statusCode).toBe(405)
        expect(envelope.error?.code).toBe('METHOD_NOT_ALLOWED')
    })
})

describe('未命中路由', () => {
    it('未知路径返回 404，requestId 由请求作用域生成', async () => {
        const response = await main({ httpMethod: 'GET', path: '/cloudbase/unknown', headers: {} })
        const envelope = readEnvelope(response)

        expect(response.statusCode).toBe(404)
        expect(envelope.error?.code).toBe('NOT_FOUND')
        expect(envelope.requestId).toMatch(/^[0-9a-f]{8}$/u)
    })
})

describe('安全响应头', () => {
    it('默认 7 项安全头在 404 分支仍然输出', async () => {
        const response = await main({ httpMethod: 'GET', path: '/cloudbase/unknown', headers: {} })

        expect(response.headers['Strict-Transport-Security']).toBe('max-age=31536000; includeSubDomains')
        expect(response.headers['Content-Security-Policy']).toBe("default-src 'none'")
        expect(response.headers['X-Content-Type-Options']).toBe('nosniff')
        expect(response.headers['X-Frame-Options']).toBe('DENY')
        expect(response.headers['Referrer-Policy']).toBe('no-referrer')
        expect(response.headers['Cache-Control']).toBe('no-store')
    })

    it('HSTS 在预检 204 分支同样输出', async () => {
        const response = await main({ httpMethod: 'OPTIONS', path: '/cloudbase/info', headers: { origin: 'https://example.com' } })

        expect(response.statusCode).toBe(204)
        expect(response.headers['Strict-Transport-Security']).toBe('max-age=31536000; includeSubDomains')
    })
})
