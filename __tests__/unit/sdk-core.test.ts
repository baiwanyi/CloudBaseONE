/**
 * SDK 内核契约测试：配置映射、响应解包、错误归一、URL 安全与动态调用。
 * 关键约束：全部为纯函数与可编程桩断言，不加载真实 SDK、不访问任何云环境；
 * 只验证对外契约，不重复实现细节。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import sdkStub, { resetMockSdk, setMockApp } from '../stubs/js-sdk'
import { CloudBaseApp } from '../../sdk/core/app'
import { CloudBaseSdkError, getSafeErrorMessage, isNotFoundErrorCode } from '../../sdk/core/errors'
import { isFunction, isRecord, readDataArray, readNumber, readString, toRecord } from '../../sdk/core/guards'
import { buildInitOptions } from '../../sdk/core/init-options'
import { createInstanceCache } from '../../sdk/core/instance-cache'
import { invokeMethod, unwrapResponse } from '../../sdk/core/invoke'
import { isRetryable, withRetry } from '../../sdk/core/retry'
import { toPaginatedList, unwrapData } from '../../sdk/core/response'
import { sanitizeHeaders, sanitizeSecret, validateUrl } from '../../sdk/core/security'
import type { MemoryStorage } from '../../sdk/core/init-options'

/** 测试用内存存储桩：异步方法与官方 SimpleStorage 契约一致 */
const storage: MemoryStorage = {
    mode: 'sync',
    getItem: () => Promise.resolve(null),
    setItem: () => Promise.resolve(),
    removeItem: () => Promise.resolve(),
    clear: () => undefined,
    getItemSync: () => null,
    setItemSync: () => undefined,
    removeItemSync: () => undefined,
}

describe('SDK 内核：配置映射', () => {
    it('最少配置生成 GATEWAY 与 none 持久化默认值', () => {
        const options = buildInitOptions({ env: 'env-1' }, storage)
        expect(options['env']).toBe('env-1')
        expect(options['endPointMode']).toBe('GATEWAY')
        expect(options['persistence']).toBe('none')
        expect(options['auth']).toEqual({ detectSessionInUrl: false })
        expect(options['storage']).toBe(storage)
    })

    it('服务端凭据映射为官方 snake_case 且不写入顶层', () => {
        const options = buildInitOptions({
            env: 'env-1',
            secretId: 'sid',
            secretKey: 'skey',
            sessionToken: 'st',
            credentials: { privateKey: 'pk', privateKeyId: 'pki', envId: 'env-1' },
        }, storage)
        expect(options['credentials']).toEqual({ private_key: 'pk', private_key_id: 'pki', env_id: 'env-1' })
        expect(options['secretId']).toBe('sid')
        expect(options['sessionToken']).toBe('st')
    })

    it('时间与上下文选项通过 Reflect 注入', () => {
        const context = { functionName: 'fn' }
        const options = buildInitOptions({ env: 'env-1', timeout: 5000, lang: 'zh-CN', context }, storage)
        expect(options['timeout']).toBe(5000)
        expect(options['lang']).toBe('zh-CN')
        expect(options['context']).toBe(context)
    })
})

describe('SDK 内核：类型守卫', () => {
    it('记录与函数判定拒绝数组与原始值', () => {
        expect(isRecord({ a: 1 })).toBe(true)
        expect(isRecord([])).toBe(false)
        expect(isRecord(null)).toBe(false)
        expect(isFunction(() => 1)).toBe(true)
        expect(isFunction('fn')).toBe(false)
    })

    it('安全读取按预期收窄并回落默认值', () => {
        expect(readString({ a: 'x' }, 'a')).toBe('x')
        expect(readString({ a: 1 }, 'a', 'fallback')).toBe('fallback')
        expect(readNumber({ n: 2 }, 'n')).toBe(2)
        expect(readNumber({ n: '2' }, 'n', 9)).toBe(9)
        expect(readDataArray({ data: [{ id: 'a' }, 1] })).toEqual([{ id: 'a' }])
        expect(readDataArray({ data: 'x' })).toEqual([])
        expect(readDataArray([{ id: 'b' }])).toEqual([{ id: 'b' }])
        expect(toRecord(undefined)).toEqual({})
    })
})

describe('SDK 内核：响应解包', () => {
    it('分页列表透传数值字段并忽略非数值', () => {
        const result = toPaginatedList<{ data: Array<Record<string, unknown>>; total?: number }>(
            { data: [{ id: 'a' }], total: 3, other: 'x' },
            ['total', 'other'],
        )
        expect(result.data).toEqual([{ id: 'a' }])
        expect(result.total).toBe(3)
        expect('other' in result).toBe(false)
    })

    it('unwrapData 拒绝缺少 data 键的响应', () => {
        expect(() => unwrapData({}, 'functions')).toThrow(CloudBaseSdkError)
        expect(() => unwrapData({ data: 1 }, 'functions')).not.toThrow()
    })

    it('unwrapResponse 把 error 字段归一为 SDK 错误', () => {
        expect(() => unwrapResponse({ error: { code: 'E_X', message: 'bad' } }, 'functions')).toThrow(CloudBaseSdkError)
        expect(unwrapResponse({ ok: true }, 'functions')).toEqual({ ok: true })
    })

    it('非记录形态的 error 字段不被静默忽略', () => {
        expect(() => unwrapResponse({ error: 'boom' }, 'functions')).toThrow(CloudBaseSdkError)
        expect(() => unwrapData({ data: null, error: new Error('bad') }, 'functions')).toThrow(CloudBaseSdkError)
    })

    it('error 优先于 data 键校验，保留真实后端错误', () => {
        expect(() => unwrapData({ error: { code: 'E_BACKEND', message: 'boom' } }, 'functions'))
            .toThrowError(expect.objectContaining({ code: 'E_BACKEND' }))
    })
})

describe('SDK 内核：错误归一', () => {
    beforeEach(() => {
        resetMockSdk()
    })

    it('按错误码与 HTTP 状态推断分类', () => {
        expect(CloudBaseSdkError.from({ code: 'AUTH_INVALID' }).category).toBe('auth')
        expect(CloudBaseSdkError.from({ code: 'E', http_code: 403 }).category).toBe('permission')
        expect(CloudBaseSdkError.from({ code: 'E', statusCode: 500 }).category).toBe('system')
        expect(CloudBaseSdkError.from({ code: 'UNKNOWN' }).category).toBe('unknown')
    })

    it('生产环境隐藏堆栈与明细', () => {
        const error = new CloudBaseSdkError('E_X', 'system', 'secret detail', { isProduction: true })
        expect(error.toJSON()).toEqual({ code: 'E_X', category: 'system', message: '服务器内部错误' })
        expect(getSafeErrorMessage(error, true)).toBe('服务器内部错误')
    })

    it('from 在已是 SDK 错误时仍可强制覆盖生产脱敏', () => {
        const error = new CloudBaseSdkError('E_X', 'system', 'secret detail', { isProduction: false })
        const hardened = CloudBaseSdkError.from(error, { isProduction: true })

        expect(hardened.toJSON().message).toBe('服务器内部错误')
        expect(error.toJSON().message).toBe('secret detail')
    })

    it('识别不存在的错误码', () => {
        expect(isNotFoundErrorCode({ code: 'DOC_NOT_EXIST' })).toBe(true)
        expect(isNotFoundErrorCode(new CloudBaseSdkError('NOT_FOUND', 'validation', 'x'))).toBe(true)
        expect(isNotFoundErrorCode({ code: 'E_OTHER' })).toBe(false)
    })
})

describe('SDK 内核：动态调用', () => {
    it('显式绑定 this 并对不支持的方法抛错', () => {
        const target = { value: 7, read(): number { return this.value } }
        expect(invokeMethod(target, 'read', [])).toBe(7)
        expect(() => invokeMethod(target, 'missing', [], { code: 'AUTH_METHOD_NOT_SUPPORTED' }))
            .toThrow(CloudBaseSdkError)
    })

    it('mock app 注入后 init 返回该实例', () => {
        const app = { marker: 'injected' }
        setMockApp(app)
        expect(sdkStub.init({}).marker).toBe('injected')
    })
})

describe('SDK 内核：URL 安全', () => {
    it('拒绝 IPv4-mapped IPv6、IPv6 回环与尾部点域名', () => {
        expect(() => validateUrl('http://[::ffff:127.0.0.1]/')).toThrow(CloudBaseSdkError)
        expect(() => validateUrl('http://[::ffff:7f00:1]/')).toThrow(CloudBaseSdkError)
        expect(() => validateUrl('http://[::1]/')).toThrow(CloudBaseSdkError)
        expect(() => validateUrl('http://localhost./')).toThrow(CloudBaseSdkError)
    })

    it('拒绝完整 IPv6 保留网段与 NAT64 映射', () => {
        expect(() => validateUrl('http://[fe81::1]/')).toThrow(CloudBaseSdkError)
        expect(() => validateUrl('http://[febf::1]/')).toThrow(CloudBaseSdkError)
        expect(() => validateUrl('http://[fec0::1]/')).toThrow(CloudBaseSdkError)
        expect(() => validateUrl('http://[64:ff9b::7f00:1]/')).toThrow(CloudBaseSdkError)
        expect(() => validateUrl('http://[2001:db8::1]/')).not.toThrow()
    })

    it('拒绝 userinfo、非标准端口与连续尾部点', () => {
        expect(() => validateUrl('http://user:pass@example.com/')).toThrow(CloudBaseSdkError)
        expect(() => validateUrl('http://example.com:6379/')).toThrow(CloudBaseSdkError)
        expect(() => validateUrl('http://localhost../')).toThrow(CloudBaseSdkError)
        expect(() => validateUrl('https://example.com/')).not.toThrow()
    })

    it('拒绝保留网段并放行公网地址', () => {
        expect(() => validateUrl('http://192.0.0.1/')).toThrow(CloudBaseSdkError)
        expect(() => validateUrl('http://198.18.0.1/')).toThrow(CloudBaseSdkError)
        expect(() => validateUrl('http://224.0.0.1/')).toThrow(CloudBaseSdkError)
        expect(() => validateUrl('https://example.com/')).not.toThrow()
    })

    it('脱敏常见的凭证请求头', () => {
        const result = sanitizeHeaders({
            Authorization: 'Bearer x',
            ' x-api-key ': 'k',
            'x-csrf-token': 't',
            'X-Visible': 'ok',
        })

        expect(result.Authorization).toBe('***REDACTED***')
        expect(result[' x-api-key ']).toBe('***REDACTED***')
        expect(result['x-csrf-token']).toBe('***REDACTED***')
        expect(result['X-Visible']).toBe('ok')
    })

    it('敏感头数组值保持数组形状且短密钥完全遮蔽', () => {
        const result = sanitizeHeaders({ 'X-Auth-Token': ['a', 'b'] })

        expect(result['X-Auth-Token']).toEqual(['***REDACTED***', '***REDACTED***'])
        expect(sanitizeSecret('abc')).toBe('****')
        expect(sanitizeSecret('long-secret-value')).toContain('****')
    })
})

describe('SDK 内核：实例缓存与配置快照', () => {
    it('全部影响初始化的配置字段参与指纹', () => {
        const cache = createInstanceCache<number>(2, () => undefined)
        const base = { env: 'env-fingerprint' }
        const key = cache.buildKey(base)

        expect(cache.buildKey(base)).toBe(key)
        expect(cache.buildKey({ ...base, region: 'ap-shanghai' })).not.toBe(key)
        expect(cache.buildKey({ ...base, endPointMode: 'CLOUD_API' })).not.toBe(key)
        expect(cache.buildKey({ ...base, timeout: 1000 })).not.toBe(key)
        expect(cache.buildKey({ ...base, auth: { persistence: 'local' } })).not.toBe(key)
        expect(cache.buildKey({ ...base, context: { accessToken: 't' } })).not.toBe(key)
        expect(cache.buildKey({
            ...base,
            credentials: { privateKey: 'pk', privateKeyId: 'pki', envId: 'env-fingerprint' },
        })).not.toBe(key)
        expect(cache.buildKey({ ...base, context: { items: new Set(['a']) } }))
            .not.toBe(cache.buildKey({ ...base, context: { items: new Set(['b']) } }))
    })

    it('循环引用与 BigInt 的 context 直接拒绝', () => {
        const cache = createInstanceCache<number>(2, () => undefined)
        const cyclic: Record<string, unknown> = {}
        cyclic['self'] = cyclic

        expect(() => cache.buildKey({ env: 'env-cyclic', context: cyclic })).toThrow(TypeError)
        expect(() => cache.buildKey({ env: 'env-bigint', context: { n: BigInt(1) } })).toThrow(TypeError)
    })

    it('配置快照剔除 context 与全部密钥字段', () => {
        setMockApp({ marker: 'snapshot' })
        const app = CloudBaseApp.getInstance({
            env: 'env-snapshot',
            secretId: 'sid',
            secretKey: 'skey',
            sessionToken: 'st',
            accessKey: 'ak',
            credentials: { privateKey: 'pk', privateKeyId: 'pki', envId: 'env-snapshot' },
            context: { extendedContext: { accessToken: 'secret' } },
        })
        const snapshot = app.getConfig()

        expect('context' in snapshot).toBe(false)
        expect('secretId' in snapshot).toBe(false)
        expect('secretKey' in snapshot).toBe(false)
        expect('sessionToken' in snapshot).toBe(false)
        expect('accessKey' in snapshot).toBe(false)
        expect('credentials' in snapshot).toBe(false)
        expect(snapshot.env).toBe('env-snapshot')
    })
})

describe('SDK 内核：重试策略', () => {
    it('识别常见瞬时网络错误', () => {
        expect(isRetryable(Object.assign(new Error('failed'), { code: 'ENOTFOUND' }))).toBe(true)
        expect(isRetryable(Object.assign(new Error('failed'), { code: 'ECONNABORTED' }))).toBe(true)
        expect(isRetryable(new Error('socket hang up'))).toBe(true)
        expect(isRetryable(new Error('validation failed'))).toBe(false)
    })

    it('非法重试次数回退默认值并有限次结束', async () => {
        let calls = 0
        const error = new CloudBaseSdkError('E_NET', 'network', 'failed')

        await expect(withRetry(async () => {
            calls += 1
            throw error
        }, { maxRetries: Number.NaN, initialDelayMs: 0 })).rejects.toBeInstanceOf(CloudBaseSdkError)
        expect(calls).toBe(4)
    })

    it('普通对象形态的网络错误同样参与重试', () => {
        expect(isRetryable({ code: 'ENOTFOUND' })).toBe(true)
        expect(isRetryable({ errorCode: 'ECONNRESET' })).toBe(true)
    })

    it('总时限到达后停止重试', async () => {
        const error = new CloudBaseSdkError('E_NET', 'network', 'failed')

        const result = withRetry(async () => {
            throw error
        }, { maxRetries: 5, initialDelayMs: 50, totalTimeoutMs: 60 })

        await expect(result).rejects.toBeInstanceOf(CloudBaseSdkError)
    })
})
