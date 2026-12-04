/**
 * 来源准入与请求日志集成测试：连真实环境验证 NoSQL 规则读写、入口守卫拦截与日志落库。
 * 复用约定：环境由 CLOUDBASE_TEST_ENV_ID 指定、API Key 由 CLOUDBASE_APIKEY 注入，夹具沿用 harness；
 * 管理端点经 main 入口调用，与线上 HTTP 形态一致。
 * 关键约束：使用文档保留的测试网段 IP 与唯一 requestId，收尾关闭准入并删除全部测试文档；
 * 不读写配对、会话等既有业务数据，不打印任何凭据。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
    applyTestConfig,
    cleanupTracked,
    hasTestEnv,
    resetRuntimeState,
    trackForCleanup,
    uniqueSuffix,
} from './harness'
import { main } from '../../cloudfunctions/cloudbase/index'
import { getConfig } from '../../cloudfunctions/cloudbase/lib/config'
import { CLOUDBASE_COLLECTIONS } from '../../cloudfunctions/cloudbase/lib/constants'
import { createStore } from '../../cloudfunctions/cloudbase/lib/store'
import { getAccessConfig } from '../../cloudfunctions/cloudbase/lib/accessControl'
import { writeRequestLog } from '../../cloudfunctions/cloudbase/lib/request-log.service'
import { sha256Hex } from '../../packages/device-auth/src/crypto'
import type { HttpResponse } from '../../packages/runtime/src/middleware'
import type { RequestLogEntry } from '../../packages/runtime/src/shared/request-log'

/** 测试网段地址：RFC 5737 保留文档段，不会与真实来源冲突 */
const ALLOWED_IP = '203.0.113.10'
const DENIED_IP = '203.0.113.20'

/** 管理端点凭据：由外部注入，缺省时用例整体跳过实际写入 */
const testApiKey = process.env['CLOUDBASE_APIKEY'] ?? ''

/** 构造根路径管理请求 */
function invokeRoot(body: Record<string, unknown>): Promise<HttpResponse> {
    return main({
        httpMethod: 'POST',
        path: '/cloudbase',
        headers: {},
        body: JSON.stringify(body),
        requestContext: { sourceIp: ALLOWED_IP },
    })
}

/** 构造设备端点请求 */
function invokeDevice(sourceIp: string): Promise<HttpResponse> {
    return main({
        httpMethod: 'GET',
        path: '/cloudbase/device/auth.devices',
        headers: {},
        requestContext: { sourceIp },
    })
}

/** 解析响应包络 */
function readEnvelope(response: HttpResponse): { readonly action: string | null; readonly error: { readonly code: string } | null } {
    return JSON.parse(response.body) as { action: string | null; error: { code: string } | null }
}

describe.skipIf(!hasTestEnv)('来源准入（真实环境）', () => {
    beforeAll(() => {
        applyTestConfig()
        resetRuntimeState()
    })

    afterAll(async () => {
        // 无论用例成功失败都关闭准入并删除规则，避免把测试环境锁死
        if (testApiKey.length > 0) {
            await invokeRoot({ action: 'accessControl.config', credential: testApiKey, enabled: false, mode: 'blacklist' })
            await invokeRoot({ action: 'accessRule.remove', credential: testApiKey, value: ALLOWED_IP })
        }
        await cleanupTracked()
    })

    it('管理 API 写入规则后真实库可回显，删除后规则消失', async () => {
        expect(testApiKey.length).toBeGreaterThan(0)
        const config = await invokeRoot({ action: 'accessControl.config', credential: testApiKey, enabled: true, mode: 'whitelist' })
        expect(config.statusCode).toBe(200)

        const added = await invokeRoot({ action: 'accessRule.set', credential: testApiKey, value: ALLOWED_IP, priority: 1 })
        expect(added.statusCode).toBe(200)
        trackForCleanup(CLOUDBASE_COLLECTIONS.accessRules, `access-rule-${sha256Hex(ALLOWED_IP)}`)

        const store = createStore(getConfig())
        const doc = await store.getDoc(CLOUDBASE_COLLECTIONS.accessRules, `access-rule-${sha256Hex(ALLOWED_IP)}`)
        expect(doc?.['value']).toBe(ALLOWED_IP)

        const listed = await invokeRoot({ action: 'accessRule.list', credential: testApiKey })
        const data = (JSON.parse(listed.body) as { data: { enabled: boolean; mode: string; rules: unknown[] } }).data
        expect(data.enabled).toBe(true)
        expect(data.rules.length).toBeGreaterThanOrEqual(1)

        const removed = await invokeRoot({ action: 'accessRule.remove', credential: testApiKey, value: ALLOWED_IP })
        expect(removed.statusCode).toBe(200)
        expect(await store.getDoc(CLOUDBASE_COLLECTIONS.accessRules, `access-rule-${sha256Hex(ALLOWED_IP)}`)).toBeNull()
        await invokeRoot({ action: 'accessControl.config', credential: testApiKey, enabled: false, mode: 'blacklist' })
    })

    it('白名单未命中的来源被入口守卫拦截，命中来源进入后续鉴权', async () => {
        expect(testApiKey.length).toBeGreaterThan(0)
        await invokeRoot({ action: 'accessControl.config', credential: testApiKey, enabled: true, mode: 'whitelist' })
        const added = await invokeRoot({ action: 'accessRule.set', credential: testApiKey, value: ALLOWED_IP })
        expect(added.statusCode).toBe(200)
        trackForCleanup(CLOUDBASE_COLLECTIONS.accessRules, `access-rule-${sha256Hex(ALLOWED_IP)}`)

        const denied = await invokeDevice(DENIED_IP)
        expect(denied.statusCode).toBe(403)
        expect(readEnvelope(denied).error?.code).toBe('AUTH_FORBIDDEN')

        const allowed = await invokeDevice(ALLOWED_IP)
        expect(allowed.statusCode).toBe(401)
        expect(readEnvelope(allowed).error?.code).toBe('AUTH_INVALID')

        await invokeRoot({ action: 'accessRule.remove', credential: testApiKey, value: ALLOWED_IP })
        await invokeRoot({ action: 'accessControl.config', credential: testApiKey, enabled: false, mode: 'blacklist' })
        expect((await getAccessConfig()).enabled).toBe(false)
    })
})

describe.skipIf(!hasTestEnv)('请求日志落库（真实环境）', () => {
    beforeAll(() => {
        applyTestConfig()
        resetRuntimeState()
    })

    afterAll(async () => {
        await cleanupTracked()
    })

    it('写入的日志可用 requestId 精确读回且字段完整', async () => {
        const requestId = `it-${uniqueSuffix()}`
        trackForCleanup(CLOUDBASE_COLLECTIONS.logs, requestId)
        const entry: RequestLogEntry = {
            requestId,
            status: 200,
            ok: true,
            durationMs: 7,
            errorCode: null,
            clientIp: ALLOWED_IP,
            clientId: null,
            action: 'device.auth/devices',
            method: 'GET',
            path: '/device/auth.devices',
            bodyBytes: 0,
        }
        expect(await writeRequestLog(entry)).toBe(true)
        const store = createStore(getConfig())
        const doc = await store.getDoc(CLOUDBASE_COLLECTIONS.logs, requestId)
        expect(doc?.['requestId']).toBe(requestId)
        expect(doc?.['action']).toBe('device.auth/devices')
        expect(doc?.['clientIp']).toBe(ALLOWED_IP)
        expect(doc?.['eventType']).toBe('device.auth/devices')
        expect(typeof doc?.['expireAt']).toBe('number')
    })
})
