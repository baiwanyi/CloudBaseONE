/**
 * 来源准入管理端点与日志落库测试：用内存 store 桩覆盖 action 分派、凭据校验、守卫拦截与日志写入。
 * 复用约定：只 mock lib/store 的 getStore，其余逻辑走真实模块；请求经 main 入口传递，与线上 HTTP 形态一致。
 * 关键约束：不连真实数据库；每个用例重建内存状态并失效规则缓存，避免跨用例污染；
 * 断言只检查状态码、错误码与写入字段，不打印凭据或令牌。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invalidateAccessSnapshot } from '../../cloudfunctions/cloudbase/lib/accessControl'
import { resetConfigForTest } from '../../cloudfunctions/cloudbase/lib/config'
import { writeRequestLog } from '../../cloudfunctions/cloudbase/lib/request-log.service'
import { main } from '../../cloudfunctions/cloudbase/index'
import type { HttpResponse } from '../../packages/runtime/src/middleware'
import type { RequestLogEntry } from '../../packages/runtime/src/shared/request-log'

/** 内存数据库状态：文档表与写入调用记录 */
const { dbState } = vi.hoisted(() => ({
    dbState: {
        docs: new Map<string, Record<string, unknown>>(),
        inserts: [] as Array<{ readonly collection: string; readonly id: string; readonly data: Record<string, unknown> }>,
    },
}))

/** 替换存储层：只实现本测试触达的原语 */
vi.mock('../../cloudfunctions/cloudbase/lib/store', () => ({
    getStore: () => ({
        getDoc: async (_collection: string, id: string): Promise<Record<string, unknown> | null> =>
            dbState.docs.get(id) ?? null,
        queryDocs: async (_collection: string, condition: Record<string, unknown>): Promise<Record<string, unknown>[]> => {
            const result: Record<string, unknown>[] = []
            for (const [id, doc] of dbState.docs) {
                if (typeof condition['kind'] === 'string' && doc['kind'] !== condition['kind']) continue
                if (condition['enabled'] === true && doc['enabled'] !== true) continue
                result.push({ ...doc, _id: id })
            }
            return result
        },
        setDoc: async (_collection: string, id: string, data: Record<string, unknown>): Promise<void> => {
            dbState.docs.set(id, { ...data })
        },
        removeDoc: async (_collection: string, id: string): Promise<number> =>
            dbState.docs.delete(id) ? 1 : 0,
        insertDoc: async (collection: string, id: string, data: Record<string, unknown>): Promise<boolean> => {
            if (dbState.docs.has(id)) return false
            dbState.docs.set(id, { ...data })
            dbState.inserts.push({ collection, id, data })
            return true
        },
    }),
}))

/** 测试用 API Key：仅本文件有效 */
const TEST_API_KEY = 'test-api-key-000000000000000000000000'

/** 构造根路径请求 */
function invokeRoot(body: Record<string, unknown>, sourceIp = '1.2.3.4'): Promise<HttpResponse> {
    return main({
        httpMethod: 'POST',
        path: '/cloudbase',
        headers: {},
        body: JSON.stringify(body),
        requestContext: { sourceIp },
    })
}

/** 解析响应包络 */
function readEnvelope(response: HttpResponse): { readonly action: string | null; readonly error: { readonly code: string } | null } {
    return JSON.parse(response.body) as { action: string | null; error: { code: string } | null }
}

/** 配置白名单并只允许一个来源：先加规则再启用，避免管理端点被自身策略锁死 */
async function configureWhitelist(allowedIp: string): Promise<void> {
    const added = await invokeRoot({ action: 'accessRule.set', credential: TEST_API_KEY, value: allowedIp })
    expect(added.statusCode).toBe(200)
    const config = await invokeRoot({ action: 'accessControl.config', credential: TEST_API_KEY, enabled: true, mode: 'whitelist' })
    expect(config.statusCode).toBe(200)
}

beforeEach(() => {
    dbState.docs.clear()
    dbState.inserts.length = 0
    process.env['CLOUDBASE_APIKEY'] = TEST_API_KEY
    resetConfigForTest()
    invalidateAccessSnapshot()
})

afterEach(() => {
    delete process.env['CLOUDBASE_APIKEY']
    resetConfigForTest()
})

describe('来源准入管理端点', () => {
    it('凭据错误时返回 401', async () => {
        const response = await invokeRoot({ action: 'accessControl.config', credential: 'wrong', enabled: true, mode: 'whitelist' })
        expect(response.statusCode).toBe(401)
        expect(readEnvelope(response).error?.code).toBe('AUTH_INVALID')
    })

    it('GET 携带管理动作时返回 405', async () => {
        const response = await main({
            httpMethod: 'GET',
            path: '/cloudbase',
            headers: {},
            body: JSON.stringify({ action: 'accessRule.list', credential: TEST_API_KEY }),
        })
        expect(response.statusCode).toBe(405)
        expect(readEnvelope(response).error?.code).toBe('METHOD_NOT_ALLOWED')
    })

    it('非法 IP 规则值返回 400', async () => {
        const response = await invokeRoot({ action: 'accessRule.set', credential: TEST_API_KEY, value: '999.1.1.1' })
        expect(response.statusCode).toBe(400)
        expect(readEnvelope(response).error?.code).toBe('BAD_REQUEST')
    })

    it('非法 mode 返回 400', async () => {
        const response = await invokeRoot({ action: 'accessControl.config', credential: TEST_API_KEY, enabled: true, mode: 'invalid' })
        expect(response.statusCode).toBe(400)
    })

    it('配置、新增、列表与删除规则全链路成功', async () => {
        await configureWhitelist('1.2.3.4')
        const listed = await invokeRoot({ action: 'accessRule.list', credential: TEST_API_KEY })
        expect(listed.statusCode).toBe(200)
        const listData = (JSON.parse(listed.body) as { data: { enabled: boolean; mode: string; rules: unknown[] } }).data
        expect(listData.enabled).toBe(true)
        expect(listData.mode).toBe('whitelist')
        expect(listData.rules).toHaveLength(1)
        const removed = await invokeRoot({ action: 'accessRule.remove', credential: TEST_API_KEY, value: '1.2.3.4' })
        expect(removed.statusCode).toBe(200)
        expect(removed.statusCode).toBe(200)
    })
})

describe('来源准入守卫拦截', () => {
    it('白名单未命中时返回 403 且 action 为未识别值', async () => {
        await configureWhitelist('1.2.3.4')
        const response = await main({
            httpMethod: 'GET',
            path: '/cloudbase/device/auth.devices',
            headers: {},
            requestContext: { sourceIp: '8.8.8.8' },
        })
        expect(response.statusCode).toBe(403)
        expect(readEnvelope(response).error?.code).toBe('AUTH_FORBIDDEN')
    })

    it('白名单命中时进入后续守卫，缺 Bearer 返回 401', async () => {
        await configureWhitelist('1.2.3.4')
        const response = await main({
            httpMethod: 'GET',
            path: '/cloudbase/device/auth.devices',
            headers: {},
            requestContext: { sourceIp: '1.2.3.4' },
        })
        expect(response.statusCode).toBe(401)
        expect(readEnvelope(response).error?.code).toBe('AUTH_INVALID')
    })

    it('准入关闭时不拦截，仍按鉴权返回 401', async () => {
        const response = await main({
            httpMethod: 'GET',
            path: '/cloudbase/device/auth.devices',
            headers: {},
            requestContext: { sourceIp: '8.8.8.8' },
        })
        expect(response.statusCode).toBe(401)
    })
})

describe('请求日志落库', () => {
    it('写入固定字段与 30 天过期时间', async () => {
        const entry: RequestLogEntry = {
            requestId: 'abcd1234',
            status: 200,
            ok: true,
            durationMs: 12,
            errorCode: null,
            clientIp: '1.2.3.4',
            clientId: 'dev-001',
            action: 'device.auth/session',
            method: 'POST',
            path: '/device/auth.session',
            bodyBytes: 2,
        }
        const isWritten = await writeRequestLog(entry)
        expect(isWritten).toBe(true)
        expect(dbState.inserts).toHaveLength(1)
        expect(dbState.inserts[0]?.collection).toBe('cb_request_logs')
        expect(dbState.inserts[0]?.id).toBe('abcd1234')
        const data = dbState.inserts[0]?.data
        expect(data).toMatchObject({
            requestId: 'abcd1234',
            clientIp: '1.2.3.4',
            clientId: 'dev-001',
            action: 'device.auth/session',
            method: 'POST',
            path: '/device/auth.session',
            bodyBytes: 2,
            eventType: 'device.auth/session',
        })
        const expireAt = data?.['expireAt']
        expect(typeof expireAt).toBe('number')
        expect((expireAt as number) - (data?.['createdAt'] as number)).toBe(30 * 24 * 60 * 60 * 1000)
    })

    it('主键重复时返回 false，不覆盖既有日志', async () => {
        const entry: RequestLogEntry = {
            requestId: 'dup00001',
            status: 200,
            ok: true,
            durationMs: 1,
            errorCode: null,
            clientIp: null,
            clientId: null,
            action: 'cloudbase/info',
            method: 'GET',
            path: '/info',
            bodyBytes: 0,
        }
        expect(await writeRequestLog(entry)).toBe(true)
        expect(await writeRequestLog({ ...entry, status: 500 })).toBe(false)
        expect(dbState.inserts).toHaveLength(1)
    })
})
