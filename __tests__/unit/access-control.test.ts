/**
 * 来源准入规则单测：覆盖规则值规范化、精确 IP 与 CIDR 匹配、白名单/黑名单判定与缺省放行。
 * 复用约定：只测 lib/accessControl 的纯函数，不连接数据库；规则由测试直接构造 AccessSnapshot。
 * 关键约束：关闭准入、来源缺失、读取失败都不得拒绝请求；IPv6 仅支持精确地址，IPv4 支持 CIDR。
 */
import { describe, expect, it } from 'vitest'
import {
    isSourceAllowed,
    normalizeRuleValue,
    type AccessRule,
    type AccessSnapshot,
} from '../../cloudfunctions/cloudbase/lib/accessControl'

/** 构造规则项：测试仅关心 value 与 enabled */
function rule(value: string, enabled = true): AccessRule {
    return { value, enabled, priority: 0, updatedAt: 0 }
}

/** 构造准入快照 */
function snapshot(enabled: boolean, mode: 'whitelist' | 'blacklist', rules: readonly AccessRule[]): AccessSnapshot {
    return { enabled, mode, rules }
}

describe('规则值规范化', () => {
    it('规范化 IPv4 前导零', () => {
        expect(normalizeRuleValue('010.002.003.004')).toBe('10.2.3.4')
    })

    it('接受 IPv4 CIDR 并规范化网络位', () => {
        expect(normalizeRuleValue('192.168.001.000/24')).toBe('192.168.1.0/24')
    })

    it('接受 IPv6 精确地址', () => {
        expect(normalizeRuleValue('2001:DB8::1')).toBe('2001:db8::1')
    })

    it('拒绝 IPv6 CIDR', () => {
        expect(normalizeRuleValue('2001:db8::/32')).toBeNull()
    })

    it('拒绝越界前缀', () => {
        expect(normalizeRuleValue('1.2.3.0/33')).toBeNull()
    })

    it('拒绝非法地址', () => {
        expect(normalizeRuleValue('999.1.1.1')).toBeNull()
    })
})

describe('来源放行判定', () => {
    it('准入关闭时全部放行', () => {
        expect(isSourceAllowed(snapshot(false, 'whitelist', []), '8.8.8.8')).toBe(true)
    })

    it('白名单模式来源缺失时拒绝', () => {
        expect(isSourceAllowed(snapshot(true, 'whitelist', [rule('1.2.3.4')]), null)).toBe(false)
    })

    it('黑名单模式来源缺失时放行', () => {
        expect(isSourceAllowed(snapshot(true, 'blacklist', [rule('1.2.3.4')]), null)).toBe(true)
    })

    it('白名单命中放行', () => {
        expect(isSourceAllowed(snapshot(true, 'whitelist', [rule('1.2.3.4')]), '1.2.3.4')).toBe(true)
    })

    it('白名单未命中拒绝', () => {
        expect(isSourceAllowed(snapshot(true, 'whitelist', [rule('1.2.3.4')]), '8.8.8.8')).toBe(false)
    })

    it('黑名单命中拒绝', () => {
        expect(isSourceAllowed(snapshot(true, 'blacklist', [rule('1.2.3.4')]), '1.2.3.4')).toBe(false)
    })

    it('黑名单未命中放行', () => {
        expect(isSourceAllowed(snapshot(true, 'blacklist', [rule('1.2.3.4')]), '8.8.8.8')).toBe(true)
    })

    it('禁用规则不参与匹配', () => {
        expect(isSourceAllowed(snapshot(true, 'whitelist', [rule('1.2.3.4', false)]), '1.2.3.4')).toBe(false)
    })

    it('IPv4 CIDR 命中网段', () => {
        expect(isSourceAllowed(snapshot(true, 'blacklist', [rule('192.168.1.0/24')]), '192.168.1.88')).toBe(false)
    })

    it('IPv4 CIDR 不命中相邻网段', () => {
        expect(isSourceAllowed(snapshot(true, 'blacklist', [rule('192.168.1.0/24')]), '192.168.2.1')).toBe(true)
    })

    it('IPv6 精确地址匹配', () => {
        expect(isSourceAllowed(snapshot(true, 'whitelist', [rule('2001:db8::1')]), '2001:db8::1')).toBe(true)
    })
})
