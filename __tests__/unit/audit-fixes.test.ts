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
