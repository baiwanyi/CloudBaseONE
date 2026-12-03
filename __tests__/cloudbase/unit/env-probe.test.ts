/**
 * 通用环境变量探针的单元测试：必填/可选语义、空白处理与形状校验回调。
 * 关键约束：探针是纯函数，不读取 process.env；可选键缺失不得计入缺失项，填写非法才计入。
 */
import { describe, expect, it } from 'vitest'
import { probeEnv } from '../../../cloudbase/packages/runtime/src/shared/env-probe'

describe('环境变量探针', () => {
    it('必填齐全时判定就绪', () => {
        expect(probeEnv({ A: 'value' }, { required: ['A'] })).toEqual({ ready: true, missingKeys: [] })
    })

    it('必填缺失或为空白时计入缺失', () => {
        expect(probeEnv({}, { required: ['A'] }).missingKeys).toEqual(['A'])
        expect(probeEnv({ A: '   ' }, { required: ['A'] }).missingKeys).toEqual(['A'])
    })

    it('可选键缺失不视为缺失', () => {
        expect(probeEnv({ A: 'value' }, { required: ['A'], optional: ['B'] })).toEqual({
            ready: true,
            missingKeys: [],
        })
    })

    it('可选键填写但形状非法时计入缺失', () => {
        const result = probeEnv(
            { A: 'value', B: 'bad' },
            {
                required: ['A'],
                optional: ['B'],
                validate: (name, value) => name !== 'B' || value === 'ok',
            },
        )
        expect(result).toEqual({ ready: false, missingKeys: ['B'] })
    })

    it('必填键形状非法时计入缺失', () => {
        expect(probeEnv({ A: 'bad' }, { required: ['A'], validate: () => false })).toEqual({
            ready: false,
            missingKeys: ['A'],
        })
    })

    it('空白可选键按未填写处理，不触发形状校验', () => {
        const result = probeEnv({ A: 'value', B: '  ' }, {
            required: ['A'],
            optional: ['B'],
            validate: (name) => name !== 'B',
        })
        expect(result).toEqual({ ready: true, missingKeys: [] })
    })
})
