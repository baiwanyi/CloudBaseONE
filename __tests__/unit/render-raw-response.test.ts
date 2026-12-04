/**
 * 原始响应出口单元测试：Content-Type 覆盖、安全头保留、二进制标志与自定义渲染钩子。
 * 复用约定：直接调用 renderRawResponse 与最小 createHttpFunction 入口，不启动服务、不连数据库。
 * 关键约束：原始出口只能覆盖 Content-Type，其余安全基线不得被附加头削弱；
 * 非法 Content-Type 必须回落为二进制流；自定义 render 抛错时回落 JSON 包络，不得让异常冒泡。
 */
import { describe, expect, it } from 'vitest'
import {
    createBaseScope,
    createHttpFunction,
    DEFAULT_SECURITY_HEADERS,
    type DispatchResult,
    renderRawResponse,
    type HttpResponse,
    type RequestScopeBase,
} from '../../packages/runtime/src/middleware'
import type { Envelope } from '../../packages/runtime/src/shared/envelope'

/** 最小入口：分发固定返回原始载荷，用于验证渲染钩子接线 */
function buildMain(render: (result: DispatchResult<string>) => HttpResponse): (event: unknown) => Promise<HttpResponse> {
    return createHttpFunction<RequestScopeBase, string>({
        createScope: createBaseScope,
        dispatch: (): Promise<DispatchResult<string>> => Promise.resolve({ status: 200, payload: '<xml>ok</xml>' }),
        normalizeError: (): DispatchResult<string> => ({ status: 500, payload: 'error' }),
        render: ({ result }): HttpResponse => render(result),
    })
}

describe('原始响应出口', () => {
    it('显式 Content-Type 覆盖基线且保留其余安全头', () => {
        const response = renderRawResponse(200, '<xml>ok</xml>', 'text/xml; charset=utf-8')

        expect(response.statusCode).toBe(200)
        expect(response.body).toBe('<xml>ok</xml>')
        expect(response.isBase64Encoded).toBe(false)
        expect(response.headers['Content-Type']).toBe('text/xml; charset=utf-8')
        expect(response.headers['X-Content-Type-Options']).toBe('nosniff')
        expect(response.headers['X-Frame-Options']).toBe('DENY')
        expect(response.headers['Content-Security-Policy']).toBe("default-src 'none'")
        expect(response.headers['Strict-Transport-Security']).toBe(DEFAULT_SECURITY_HEADERS['Strict-Transport-Security'])
    })

    it('含控制字符的 Content-Type 回落为二进制流', () => {
        const response = renderRawResponse(200, 'x', 'text/xml\r\nX-Injected: 1')

        expect(response.headers['Content-Type']).toBe('application/octet-stream')
        expect(response.headers['X-Injected']).toBeUndefined()
    })

    it('附加头不得覆盖安全基线', () => {
        const response = renderRawResponse(200, 'x', 'text/plain', {
            'X-Frame-Options': 'SAMEORIGIN',
            'Cache-Control': 'public',
            'X-Trace': 'abc',
        })

        expect(response.headers['X-Frame-Options']).toBe('DENY')
        expect(response.headers['Cache-Control']).toBe('no-store')
        expect(response.headers['X-Trace']).toBe('abc')
    })

    it('二进制响应带上 base64 标志', () => {
        const response = renderRawResponse(200, 'aGVsbG8=', 'image/png', {}, DEFAULT_SECURITY_HEADERS, true)

        expect(response.isBase64Encoded).toBe(true)
        expect(response.headers['Content-Type']).toBe('image/png')
    })
})

describe('入口渲染钩子', () => {
    it('钩子可返回非 JSON 的原始响应', async () => {
        const main = buildMain((result) => renderRawResponse(result.status, result.payload, 'text/xml; charset=utf-8'))
        const response = await main({ httpMethod: 'POST', path: '/callback', headers: {} })

        expect(response.statusCode).toBe(200)
        expect(response.body).toBe('<xml>ok</xml>')
        expect(response.headers['Content-Type']).toBe('text/xml; charset=utf-8')
    })

    it('钩子抛错时回落六字段兜底包络而非让异常冒泡', async () => {
        const main = buildMain((): HttpResponse => {
            throw new Error('render failed')
        })
        const response = await main({ httpMethod: 'GET', path: '/x', headers: {} })

        expect(response.statusCode).toBe(500)
        const body = JSON.parse(response.body) as Envelope<string>
        expect(body.ok).toBe(false)
        expect(body.data).toBeNull()
        expect(body.error?.code).toBe('INTERNAL_ERROR')
        expect(response.headers['Content-Type']).toBe('application/json; charset=utf-8')
    })
})
