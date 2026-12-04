/**
 * 审计修复回归测试：覆盖窗口计数固定窗口与完成钩子全吞。
 * 复用约定：全部在内存态验证，不连数据库、不启动真实 HTTP 服务；只断言对外可观察行为。
 * 关键约束：窗口计数不得随打点次数线性增长内存；完成钩子抛非 Error 时不得让 main 拒绝，
 * 而 runSideEffectSafely 默认仍重抛非 Error。
 */
import { describe, expect, it, vi } from 'vitest'
import {
    createHttpFunction,
    createWindowCounter,
    runSideEffectSafely,
} from '../../packages/runtime/src/middleware'
import { runPipeline } from '../../packages/runtime/src/core/pipeline'
import { createRouteTable } from '../../packages/runtime/src/core/router'
import { canonicalJson } from '../../packages/runtime/src/middleware/security/crypto'
import { inspectJsonShape } from '../../packages/runtime/src/middleware/http/json'
import { renderResponse } from '../../packages/runtime/src/middleware/http/response'
import { sanitizeText } from '../../packages/runtime/src/middleware/security/sanitize'
import { probeEnv } from '../../packages/runtime/src/shared/env-probe'
import { createFailureLockout } from '../../packages/device-auth/src/lockout'
import { encryptSecret } from '../../packages/device-auth/src/crypto'
import { readClientSecrets } from '../../packages/device-auth/src/signature'
import type { ClientRecord } from '../../packages/device-auth/src'
import type { LockoutStore } from '../../packages/device-auth/src'
describe('窗口计数器', () => {
    it('单键高频打点保持 O(1)，窗口到期后重置', () => {
        const counter = createWindowCounter()
        const first = counter.bump('k', 10_000)
        for (let index = 0; index < 1000; index += 1) {
            counter.bump('k', 10_000)
        }
        expect(counter.bump('k', 10_000)).toBe(first + 1001)
        expect(counter.bump('k', 0)).toBe(1)
    })

    it('命中已有键刷新 LRU 顺序，不被新键挤掉', () => {
        const counter = createWindowCounter({ maxEntries: 2 })
        counter.bump('b', 10_000)
        counter.bump('a', 10_000)
        // 访问 a 刷新其顺序，使 b 成为最久未使用
        counter.bump('a', 10_000)
        counter.bump('c', 10_000)
        expect(counter.bump('a', 10_000)).toBe(3)
    })
})

describe('完成钩子异常隔离', () => {
    it('等待钩子抛非 Error 时 main 仍返回响应', async () => {
        const main = createHttpFunction({
            createScope: (seed) => ({ ...seed, clientIp: null, bodyBytes: 0, bodyDigest: '' }),
            dispatch: async () => ({ status: 200, payload: { ok: true } }),
            normalizeError: () => ({ status: 500, payload: { ok: false } }),
            shouldAwaitCompletion: true,
            onCompleted: () => {
                throw 'string-failure'
            },
        })
        const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        const response = await main({ httpMethod: 'GET', path: '/x', headers: {} })
        expect(response.statusCode).toBe(200)
        spy.mockRestore()
    })

    it('runSideEffectSafely 默认仍重抛非 Error', async () => {
        await expect(runSideEffectSafely('x', () => {
            throw 'boom'
        })).rejects.toBe('boom')
    })
})

describe('响应头安全', () => {
    it('附加头不得覆盖安全基线', () => {
        const response = renderResponse(200, { ok: true }, { 'Content-Type': 'text/html' })
        expect(response.headers['Content-Type']).toBe('application/json; charset=utf-8')
    })

    it('含控制字符的头整条丢弃', () => {
        const response = renderResponse(200, { ok: true }, { 'X-Evil': 'a\r\nInjected: 1' })
        expect(response.headers['X-Evil']).toBeUndefined()
    })
})

describe('动态路由参数', () => {
    it('解码后的路径分隔符与父级跳转被拒绝', () => {
        const table = createRouteTable<string>()
        table.register('GET', '/files/:name', 'handler')
        expect(() => table.lookup('GET', '/files/..%2F..%2Fetc')).toThrow('路径参数不合法')
        expect(table.lookup('GET', '/files/a%20b')).toMatchObject({ hit: { params: { name: 'a b' } } })
    })
})

describe('双槽凭据解密', () => {
    const masterKey = Buffer.alloc(32, 7)
    const client: ClientRecord = {
        _id: 'dev-1',
        deviceId: 'device-1',
        group: 'test',
        role: 'owner',
        deviceName: '测试设备',
        status: 'active',
        secretCipher: encryptSecret('wrong-key-cipher', Buffer.alloc(32, 9)),
        secretCipherNext: encryptSecret('current-secret', masterKey),
        actions: ['test.*'],
        accounts: [],
        qps: 5,
        burst: 10,
        dailyQuota: { read: 100, write: 10, upload: 5, publish: 1 },
        createdAt: 0,
        lastSeenAt: null,
    }

    it('当前槽解密失败时仍可用下一槽认证', () => {
        expect(readClientSecrets(client, [masterKey])).toContain('current-secret')
    })

    it('两槽都不可用时抛错', () => {
        expect(() => readClientSecrets({ ...client, secretCipherNext: null }, [masterKey])).toThrow()
    })
})

describe('P3 边界修复', () => {
    it('日志脱敏过滤 C1 控制字符与行分隔符', () => {
        const result = sanitizeText('a\u0085b\u2028c')
        expect(result).not.toContain('\u0085')
        expect(result).not.toContain('\u2028')
    })

    it('规范化 JSON 对 undefined 恒定返回字符串', () => {
        expect(canonicalJson(undefined)).toBe('null')
    })

    it('环境变量探针不误读原型链键', () => {
        expect(probeEnv({}, { required: ['__proto__'] }).missingKeys).toEqual(['__proto__'])
    })

    it('形状校验识别循环引用而不是栈溢出', () => {
        const cyclic: Record<string, unknown> = {}
        cyclic['self'] = cyclic
        expect(inspectJsonShape(cyclic, 0, { keys: 0 })).toContain('循环引用')
    })

    it('管道保留中间件原始业务异常', async () => {
        class BusinessError extends Error {}
        const original = new BusinessError('业务错误')
        await expect(runPipeline([
            async (_ctx, next) => {
                try {
                    await next()
                } catch {
                    // 吞掉下游异常但不重抛
                }
            },
            async () => {
                throw original
            },
        ], { request: {} as never, scope: {} })).rejects.toBe(original)
    })
})

describe('失败锁定窗口', () => {
    it('跨窗口重置时同步刷新 expireAt', async () => {
        const docs = new Map<string, Record<string, unknown>>()
        const store: LockoutStore = {
            get: async (id) => docs.get(id) ?? null,
            insert: async (id, value) => {
                if (docs.has(id)) return false
                docs.set(id, value)
                return true
            },
            incWhereLessThan: async (id, field, delta) => {
                const current = docs.get(id)
                if (current === undefined) return 0
                docs.set(id, { ...current, [field]: Number(current[field] ?? 0) + delta })
                return 1
            },
            updateWhereLt: async (id, _field, _value, patch) => {
                const current = docs.get(id)
                if (current === undefined) return 0
                docs.set(id, { ...current, ...patch })
                return 1
            },
            update: async (id, patch) => {
                const current = docs.get(id)
                if (current === undefined) return 0
                docs.set(id, { ...current, ...patch })
                return 1
            },
            remove: async (id) => (docs.delete(id) ? 1 : 0),
        }
        const lockout = createFailureLockout({
            store,
            namespace: 'test',
            failureLimit: 5,
            windowMs: 1000,
            lockMs: 5000,
        })
        // 预置一个已过期的窗口与过期时间，触发重置路径
        docs.set('lock:test:k', {
            failCount: 3,
            windowStart: Date.now() - 5_000,
            expireAt: Date.now() + 10,
            lockedUntil: 0,
        })
        await lockout.noteFailure('k')
        const record = docs.get('lock:test:k')
        expect(record?.['failCount']).toBe(1)
        // expireAt 必须被刷新到新窗口终点，而不是保留即将到期的旧值
        expect(typeof record?.['expireAt']).toBe('number')
        expect((record?.['expireAt'] as number) - Date.now()).toBeGreaterThan(900)
    })
})
