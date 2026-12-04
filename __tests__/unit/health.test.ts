/**
 * 健康检查单元测试：入口包络、安全响应头、单调耗时与配置探针密钥校验。
 * 复用约定：直接调用入口并断言可观察结果，不启动真实服务、不连数据库；
 * 配置相关场景借 vi.resetModules 重新求值按进程缓存的探针。
 * 关键约束：所有分支必须是六字段包络且不回显内部细节；异常路径仍记录耗时；
 * 非规范 base64 密钥不得误判为就绪。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HealthData } from '../../cloudfunctions/health/lib/response'
import type { HttpResponse } from '../../packages/runtime/src/middleware/http/types'
import type { Envelope } from '../../packages/runtime/src/shared/envelope'

const ENVELOPE_KEYS = ['action', 'data', 'error', 'meta', 'ok', 'requestId']
const HEALTH_DATA_KEYS = ['apiVersion', 'isConfigReady', 'serverTime', 'windowSeconds']

/** 载入入口：重置模块以隔离按进程缓存的配置探针 */
async function loadMain(): Promise<(event: unknown) => Promise<HttpResponse>> {
    vi.resetModules()
    const entry = await import('../../cloudfunctions/health/index')
    return entry.main
}

/** 解析响应体并断言六字段包络 */
function readEnvelope(response: HttpResponse): Envelope<HealthData> {
    const body = JSON.parse(response.body) as Envelope<HealthData>
    expect(Object.keys(body).sort()).toEqual(ENVELOPE_KEYS)
    return body
}

afterEach(() => {
    vi.unstubAllEnvs()
})

describe('健康检查入口', () => {
    it('GET /health 返回四项健康数据与成功包络', async () => {
        const response = await (await loadMain())({ httpMethod: 'GET', path: '/health', headers: {} })

        expect(response.statusCode).toBe(200)
        const body = readEnvelope(response)
        expect(body.ok).toBe(true)
        expect(body.action).toBeNull()
        expect(body.error).toBeNull()
        if (body.data === null) throw new Error('成功响应必须携带健康数据')
        expect(Object.keys(body.data).sort()).toEqual(HEALTH_DATA_KEYS)
        expect(body.data.apiVersion).toBe('v1')
        expect(body.data.isConfigReady).toBe(true)
        expect(body.data.windowSeconds).toBe(300)
        expect(typeof body.data.serverTime).toBe('number')
    })

    it('未知路径返回 404 与 NOT_FOUND', async () => {
        const response = await (await loadMain())({ httpMethod: 'GET', path: '/unknown', headers: {} })

        expect(response.statusCode).toBe(404)
        const body = readEnvelope(response)
        expect(body.ok).toBe(false)
        expect(body.data).toBeNull()
        expect(body.error?.code).toBe('NOT_FOUND')
    })

    it('方法不符返回 405 与允许方法', async () => {
        const response = await (await loadMain())({ httpMethod: 'POST', path: '/health', headers: {} })

        expect(response.statusCode).toBe(405)
        const body = readEnvelope(response)
        expect(body.ok).toBe(false)
        expect(body.data).toBeNull()
        expect(body.error?.code).toBe('METHOD_NOT_ALLOWED')
        expect(body.error?.message).toContain('GET')
    })

    it('配置缺失时仍返回 200 且 isConfigReady=false', async () => {
        vi.stubEnv('CLOUDBASE_MASTER_KEY', undefined)
        const response = await (await loadMain())({ httpMethod: 'GET', path: '/health', headers: {} })

        expect(response.statusCode).toBe(200)
        const body = readEnvelope(response)
        expect(body.ok).toBe(true)
        if (body.data === null) throw new Error('配置缺失仍须返回健康数据')
        expect(body.data.isConfigReady).toBe(false)
    })

    it('所有响应头都带完整 HSTS 且不含被弱化的覆盖值', async () => {
        const paths = ['/health', '/unknown']
        for (const path of paths) {
            const response = await (await loadMain())({ httpMethod: 'GET', path, headers: {} })
            expect(response.headers['Strict-Transport-Security']).toBe('max-age=31536000; includeSubDomains')
            expect(response.headers['Content-Security-Policy']).toBe("default-src 'none'")
            expect(response.headers['X-Content-Type-Options']).toBe('nosniff')
            expect(response.headers['X-Frame-Options']).toBe('DENY')
            expect(response.headers['Referrer-Policy']).toBe('no-referrer')
        }
    })
})

describe('单调耗时', () => {
    it('成功包络的 durationMs 为非负有限数', async () => {
        const response = await (await loadMain())({ httpMethod: 'GET', path: '/health', headers: {} })
        const body = readEnvelope(response)

        expect(Number.isFinite(body.meta.durationMs)).toBe(true)
        expect(body.meta.durationMs).toBeGreaterThanOrEqual(0)
    })

    it('405 分支的 Allow 头声明允许方法', async () => {
        const response = await (await loadMain())({ httpMethod: 'POST', path: '/health', headers: {} })

        expect(response.headers['Allow']).toBe('GET')
    })
})

describe('配置探针密钥形状校验', () => {
    const validKey = Buffer.alloc(32, 7).toString('base64')

    /** 载入探针：重置模块以隔离按进程缓存的结果 */
    async function loadReady(key: string | undefined): Promise<boolean> {
        vi.resetModules()
        vi.stubEnv('CLOUDBASE_MASTER_KEY', key)
        const { getPlatformConfig } = await import('../../cloudfunctions/health/lib/config')
        return getPlatformConfig().ready
    }

    it('规范 base64 的 32 字节主密钥判定为就绪', async () => {
        expect(await loadReady(validKey)).toBe(true)
    })

    it('追加非法字符的 base64 不被误判为就绪', async () => {
        expect(await loadReady(`${validKey}!`)).toBe(false)
    })

    it('缺少填充的 base64 不被误判为就绪', async () => {
        expect(await loadReady(validKey.slice(0, -1))).toBe(false)
    })
})
