/**
 * 幂等键派生单元测试：规范化 JSON 的键序无关性、内容敏感性、记录主键的多维度隔离。
 * 复用约定：派生算法是跨端契约——云端只校验格式，客户端负责按业务内容稳定派生，
 * 两端用同一组向量校验（见 __tests__/vectors/idempotency.json，客户端测试共用同一份）。
 * 关键约束：派生不得含随机数，否则每次重试都是新键，去重完全失效。
 */
import { describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from '../../../cloudbase/cloudfunctions/wechat/lib/crypto'
import { toIdempotencyRecordId } from '../../../cloudbase/cloudfunctions/wechat/lib/admission'
import vectors from '../../vectors/idempotency.json'

/**
 * 派生幂等键：`sha256(canonicalJson({ action, account, payload }))`。
 * 把 action 纳入摘要，使同一设备在不同动作上使用相同键值时不会互相干扰。
 */
function deriveKey(action: string, account: string, payload: unknown): string {
    return sha256Hex(canonicalJson({ action, account, payload }))
}

/** 12 组跨端共用向量：直接读取共用 JSON，避免两侧内联副本漂移 */
const VECTORS: readonly { action: string; account: string; payload: unknown }[] = vectors

describe('规范化 JSON', () => {
    it('键序不同但语义相同得到同一串', () => {
        const left = canonicalJson({ b: 1, a: 2, c: { z: 3, y: 4 } })
        const right = canonicalJson({ a: 2, c: { y: 4, z: 3 }, b: 1 })
        expect(left).toBe(right)
        expect(left).toBe('{"a":2,"b":1,"c":{"y":4,"z":3}}')
    })

    it('嵌套数组内的对象同样按键排序', () => {
        const left = canonicalJson([{ b: 1, a: 2 }])
        const right = canonicalJson([{ a: 2, b: 1 }])
        expect(left).toBe(right)
    })

    it('数组顺序是业务语义，不参与排序', () => {
        expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]))
    })

    it('无多余空白', () => {
        expect(canonicalJson({ a: 1, b: 2 })).toBe('{"a":1,"b":2}')
    })
})

describe('键派生稳定性', () => {
    it('同一输入重复派生结果一致', () => {
        for (const vector of VECTORS) {
            const first = deriveKey(vector.action, vector.account, vector.payload)
            const second = deriveKey(vector.action, vector.account, vector.payload)
            expect(first, vector.action).toBe(second)
            expect(first, vector.action).toHaveLength(64)
        }
    })

    it('12 组向量派生出的键互不相同', () => {
        const keys = VECTORS.map((vector) => deriveKey(vector.action, vector.account, vector.payload))
        expect(new Set(keys).size).toBe(VECTORS.length)
    })

    it('内容一改即变成新键', () => {
        const base = deriveKey('draft.add', 'zhai-main', { articles: [{ title: '第一章' }] })
        const changed = deriveKey('draft.add', 'zhai-main', { articles: [{ title: '第一章 ' }] })
        expect(base).not.toBe(changed)
    })

    it('键序变化不改变键值', () => {
        const left = deriveKey('draft.add', 'zhai-main', { title: 'x', content: 'y' })
        const right = deriveKey('draft.add', 'zhai-main', { content: 'y', title: 'x' })
        expect(left).toBe(right)
    })

    it('账号变化改变键值', () => {
        const left = deriveKey('tag.create', 'zhai-main', { tag: { name: 'A' } })
        const right = deriveKey('tag.create', 'zhai-backup', { tag: { name: 'A' } })
        expect(left).not.toBe(right)
    })
})

describe('幂等记录主键', () => {
    it('包含 clientId 与 action 两个维度，跨设备跨动作不碰撞', () => {
        const key = 'stable-key-0001'
        const base = toIdempotencyRecordId('dev-aaaaaa', 'draft.add', key)
        expect(base).toHaveLength(64)
        expect(toIdempotencyRecordId('dev-bbbbbb', 'draft.add', key)).not.toBe(base)
        expect(toIdempotencyRecordId('dev-aaaaaa', 'draft.submit', key)).not.toBe(base)
        expect(toIdempotencyRecordId('dev-aaaaaa', 'draft.add', 'stable-key-0002')).not.toBe(base)
    })

    it('同一组合重复计算稳定', () => {
        const first = toIdempotencyRecordId('dev-aaaaaa', 'draft.add', 'stable-key-0001')
        const second = toIdempotencyRecordId('dev-aaaaaa', 'draft.add', 'stable-key-0001')
        expect(first).toBe(second)
    })
})
