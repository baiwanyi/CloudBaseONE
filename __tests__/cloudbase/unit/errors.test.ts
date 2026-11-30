/**
 * 错误归一单元测试：微信错误码分类、三种 delivery 判定、中文文案与 HTTP 状态映射。
 * 关键约束：分类结果决定「是否重试」与「是否先刷新 Token」，两者错配会直接导致重复实体或互踢；
 * 所有失败文案必须是中文可执行提示，不透出英文 errmsg。
 */
import { describe, expect, it } from 'vitest'
import {
    ProxyError,
    classifyDelivery,
    classifyErrcode,
    describeErrcode,
    rateLimited,
    upstreamError,
} from '../../../cloudbase/cloudfunctions/wechat/lib/errors'

/** 常见的英文错误片段：中文文案里不应出现 */
const ENGLISH_ERROR_FRAGMENTS = ['invalid', 'error occurred', 'not found', 'forbidden', 'unknown errcode']

describe('微信错误码分类', () => {
    it('40001 / 40014 / 42001 触发刷新 Token 且可重试', () => {
        for (const errcode of [40001, 40014, 42001]) {
            const classification = classifyErrcode(errcode, 'delivered')
            expect(classification.refreshToken, String(errcode)).toBe(true)
            expect(classification.retryable, String(errcode)).toBe(true)
        }
    })

    it('-1 / 45002 / 45003 可重试但不刷新 Token', () => {
        for (const errcode of [-1, 45002, 45003]) {
            const classification = classifyErrcode(errcode, 'delivered')
            expect(classification.refreshToken, String(errcode)).toBe(false)
            expect(classification.retryable, String(errcode)).toBe(true)
        }
    })

    it('45009 / 45011 / 45029 不可重试并给出 retryAfterSeconds', () => {
        for (const errcode of [45009, 45011, 45029]) {
            const classification = classifyErrcode(errcode, 'delivered')
            expect(classification.retryable, String(errcode)).toBe(false)
            expect(classification.retryAfterSeconds, String(errcode)).toBeGreaterThan(0)
        }
    })

    it('48001 / 40164 / 40125 / 40013 不可重试', () => {
        for (const errcode of [48001, 40164, 40125, 40013]) {
            expect(classifyErrcode(errcode, 'delivered').retryable, String(errcode)).toBe(false)
        }
    })

    it('参数类错误码不可重试', () => {
        for (const errcode of [40007, 45166, 61500, 61501, 88007]) {
            expect(classifyErrcode(errcode, 'delivered').retryable, String(errcode)).toBe(false)
        }
    })

    it('网络未送达可重试', () => {
        expect(classifyErrcode(null, 'notDelivered').retryable).toBe(true)
    })

    it('网络不确定可重试（是否真的重试由动作的幂等标记决定）', () => {
        expect(classifyErrcode(null, 'uncertain').retryable).toBe(true)
    })
})

describe('送达三态判定', () => {
    it('DNS 解析失败判定为 notDelivered', () => {
        const error = Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } })
        expect(classifyDelivery(error)).toBe('notDelivered')
    })

    it('连接被拒绝判定为 notDelivered', () => {
        const error = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
        expect(classifyDelivery(error)).toBe('notDelivered')
    })

    it('TLS 握手失败判定为 notDelivered', () => {
        const error = Object.assign(new Error('fetch failed'), { cause: { code: 'CERT_HAS_EXPIRED' } })
        expect(classifyDelivery(error)).toBe('notDelivered')
    })

    it('主动中止（超时）判定为 uncertain', () => {
        const error = Object.assign(new Error('aborted'), { name: 'AbortError' })
        expect(classifyDelivery(error)).toBe('uncertain')
    })

    it('连接中途断开判定为 uncertain', () => {
        const error = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } })
        expect(classifyDelivery(error)).toBe('uncertain')
    })

    it('无法识别的异常判定为 uncertain（保守，不重试）', () => {
        expect(classifyDelivery(new Error('weird'))).toBe('uncertain')
        expect(classifyDelivery('string error')).toBe('uncertain')
    })
})

describe('中文文案', () => {
    it('已登记错误码返回中文提示且不含英文错误片段', () => {
        const codes = [40164, 40001, 40014, 42001, 45009, 48001, 40005, 40006, 45166, 61500, 88000, -1]
        for (const code of codes) {
            const message = describeErrcode(code)
            expect(message.length, String(code)).toBeGreaterThan(0)
            const lower = message.toLowerCase()
            for (const fragment of ENGLISH_ERROR_FRAGMENTS) {
                expect(lower.includes(fragment), `${code} 含英文片段 ${fragment}`).toBe(false)
            }
        }
    })

    it('未登记错误码的兜底文案带数字错误码且无英文原文', () => {
        const message = describeErrcode(99999)
        expect(message).toContain('99999')
        expect(message.toLowerCase()).not.toContain('unknown')
    })
})

describe('HTTP 状态映射', () => {
    it('各错误码落到文档约定的状态', () => {
        const cases: readonly [ConstructorParameters<typeof ProxyError>[0]['code'], number][] = [
            ['BAD_REQUEST', 400],
            ['IDEMPOTENCY_KEY_REQUIRED', 400],
            ['AUTH_INVALID', 401],
            ['AUTH_FORBIDDEN', 403],
            ['IP_BLOCKED', 403],
            ['ACTION_UNKNOWN', 404],
            ['NOT_FOUND', 404],
            ['METHOD_NOT_ALLOWED', 405],
            ['IDEMPOTENT_INFLIGHT', 409],
            ['PAYLOAD_TOO_LARGE', 413],
            ['RATE_LIMITED', 429],
            ['INTERNAL_ERROR', 500],
            ['CREDENTIAL_INVALID', 500],
            ['CONFIG_MISSING', 500],
            ['UPSTREAM_UNAVAILABLE', 502],
            ['CIRCUIT_OPEN', 503],
            ['TOKEN_REFRESH_BUSY', 503],
        ]
        for (const [code, status] of cases) {
            expect(new ProxyError({ code }).status, code).toBe(status)
        }
    })

    it('上游业务错误走 HTTP 200 并保留 errcode', () => {
        const error = upstreamError(45009, { retryable: false, refreshToken: false, kind: 'quota', retryAfterSeconds: 3600 })
        expect(error.status).toBe(200)
        expect(error.errcode).toBe(45009)
        expect(error.toPayload().retryAfterSeconds).toBe(3600)
    })

    it('限流错误带 retryAfterSeconds 且标记可重试', () => {
        const error = rateLimited(30)
        expect(error.status).toBe(429)
        expect(error.retryAfterSeconds).toBe(30)
        expect(error.toPayload().retryable).toBe(true)
    })

    it('payload 六字段中的 error 子结构齐全', () => {
        const payload = new ProxyError({ code: 'AUTH_INVALID' }).toPayload()
        expect(Object.keys(payload).sort()).toEqual(['code', 'errcode', 'message', 'retryable'])
    })
})
