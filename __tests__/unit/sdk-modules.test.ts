/**
 * SDK 薄适配函数契约测试：会话字段转换、上传策略校验、云函数选项过滤。
 * 关键约束：全部为纯函数断言，不加载真实 SDK、不访问云环境；
 * 官方 API 由消费端直接使用，本文件只验证框架适配层的增量逻辑。
 */
import { describe, expect, it } from 'vitest'
import {
    adaptSession,
    sanitizeFunctionOptions,
    toOfficialSession,
    validateConnectorMethod,
    validatePresignExpiry,
    validateUploadPolicy,
} from '../../sdk/adapters'
import { CloudBaseSdkError } from '../../sdk/core/errors'
import {
    sanitizeLimit,
    sanitizeSkip,
    validateAggregateStructure,
    validateFilter,
    validateWriteData,
} from '../../sdk/modules/database'

describe('SDK 适配：认证会话字段转换', () => {
    it('官方 snake_case 会话转换为框架 camelCase', () => {
        const result = adaptSession({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, user: { id: 'u1' } })
        expect(result.accessToken).toBe('at')
        expect(result.refreshToken).toBe('rt')
        expect(result.expiresIn).toBe(3600)
        expect(result.user).toEqual({ id: 'u1' })
    })

    it('已是 camelCase 的会话原样保留', () => {
        const result = adaptSession({ accessToken: 'at', refreshToken: 'rt' })
        expect(result.accessToken).toBe('at')
        expect(result.refreshToken).toBe('rt')
    })

    it('非对象输入返回空对象', () => {
        expect(adaptSession(null)).toEqual({})
        expect(adaptSession('token')).toEqual({})
    })

    it('框架会话可转换回官方 setSession 需要的形状', () => {
        const result = toOfficialSession({ accessToken: 'at', refreshToken: 'rt' })
        expect(result).toMatchObject({ access_token: 'at', refresh_token: 'rt' })
    })
})

describe('SDK 适配：存储上传策略', () => {
    it('无白名单时仍拒绝非法路径', () => {
        expect(() => validateUploadPolicy({ cloudPath: '../secret.txt' })).toThrow(CloudBaseSdkError)
        expect(() => validateUploadPolicy({ cloudPath: '/absolute.txt' })).toThrow(CloudBaseSdkError)
        expect(() => validateUploadPolicy({ cloudPath: 'dir/' })).toThrow(CloudBaseSdkError)
        expect(() => validateUploadPolicy({ cloudPath: 'a/b.txt', filePath: 'ok' })).not.toThrow()
    })

    it('MIME 白名单校验：缺失或不在白名单时抛错', () => {
        const config = { allowedMimeTypes: ['image/png'] }
        expect(() => validateUploadPolicy({ cloudPath: 'a.png' }, config)).toThrow(CloudBaseSdkError)
        expect(() => validateUploadPolicy({ cloudPath: 'a.png', mimeType: 'image/jpeg' }, config)).toThrow(CloudBaseSdkError)
        expect(() => validateUploadPolicy({ cloudPath: 'a.png', mimeType: 'image/png' }, config)).not.toThrow()
    })

    it('扩展名白名单校验兼容带点与不带点写法', () => {
        const config = { allowedExtensions: ['.PNG'] }
        expect(() => validateUploadPolicy({ cloudPath: 'a.jpg', mimeType: 'image/jpeg' }, config)).toThrow(CloudBaseSdkError)
        expect(() => validateUploadPolicy({ cloudPath: 'a.png', mimeType: 'image/png' }, config)).not.toThrow()
    })

    it('大小限制以显式 size 优先，超限抛错', () => {
        const config = { maxFileSize: 10 }
        expect(() => validateUploadPolicy({ cloudPath: 'a.txt', filePath: 'x'.repeat(11) }, config)).toThrow(CloudBaseSdkError)
        expect(() => validateUploadPolicy({ cloudPath: 'a.txt', size: 5 }, config)).not.toThrow()
        expect(() => validateUploadPolicy({ cloudPath: 'a.txt', size: Number.NaN })).toThrow(CloudBaseSdkError)
    })

    it('预签名有效期钳制在 300–900 秒', () => {
        expect(validatePresignExpiry()).toBe(300)
        expect(validatePresignExpiry(0)).toBe(300)
        expect(validatePresignExpiry(600)).toBe(600)
        expect(validatePresignExpiry(2000)).toBe(900)
        expect(validatePresignExpiry(600, 400)).toBe(400)
    })
})

describe('SDK 适配：云函数选项过滤', () => {
    it('只透传官方字段，callback 与 retry 不进入底层', () => {
        const result = sanitizeFunctionOptions({
            name: 'fn',
            data: { a: 1 },
            method: 'POST',
            parse: true,
            callback: () => undefined,
            retry: true,
        })
        expect(result).toEqual({ name: 'fn', data: { a: 1 }, method: 'POST', parse: true })
        expect(result).not.toHaveProperty('callback')
        expect(result).not.toHaveProperty('retry')
    })

    it('连接器方法白名单：缺省 post，拒绝非法方法', () => {
        expect(validateConnectorMethod()).toBe('post')
        expect(validateConnectorMethod('GET')).toBe('get')
        expect(() => validateConnectorMethod('eval')).toThrow(CloudBaseSdkError)
    })
})

describe('SDK 数据库：安全校验', () => {
    it('写入载荷的嵌套保留字段被拒绝', () => {
        expect(() => validateWriteData({ profile: { _openid: 'x' } })).toThrow(CloudBaseSdkError)
        expect(() => validateWriteData({ values: [{ _id: 'x' }] })).toThrow(CloudBaseSdkError)
        expect(() => validateWriteData({ _id: 'ok' }, { allowId: true })).not.toThrow()
    })

    it('过滤器整树键预算、数组长度与非对象入参被拒绝', () => {
        const root: Record<string, unknown> = {}
        let cursor = root
        for (let index = 0; index < 12; index += 1) {
            const next: Record<string, unknown> = {}
            cursor[`k${String(index)}`] = next
            cursor = next
        }
        expect(() => validateFilter(null as never)).toThrow(CloudBaseSdkError)
        expect(() => validateFilter(root)).toThrow(CloudBaseSdkError)
        expect(() => validateFilter({ a: Array.from({ length: 1001 }, () => 1) })).toThrow(CloudBaseSdkError)
    })

    it('分页参数取整后再透传', () => {
        expect(sanitizeLimit(1.5)).toBe(1)
        expect(sanitizeLimit(Number.POSITIVE_INFINITY)).toBe(20)
        expect(sanitizeSkip(2.9)).toBe(2)
    })

    it('聚合阶段允许 $expr/$lookup 表达式，查询过滤仍拒绝', () => {
        const expression = { $expr: { $eq: ['$a', 1] }, $lookup: { from: 'x' } }

        expect(() => validateAggregateStructure(expression)).not.toThrow()
        expect(() => validateFilter({ $expr: { $eq: ['$a', 1] } })).toThrow(CloudBaseSdkError)
    })

    it('写入载荷中的 command 实例不参与保留字段递归', () => {
        class CommandLike {
            readonly operator = 'set'
            constructor(readonly value: Record<string, unknown>) {}
        }

        expect(() => validateWriteData({ count: new CommandLike({ _id: 'x' }) })).not.toThrow()
    })
})

describe('SDK 适配：上传与云函数边界', () => {
    it('拒绝编码穿越与控制字符路径', () => {
        expect(() => validateUploadPolicy({ cloudPath: 'a%2e%2e%2fsecret', filePath: 'ok' })).toThrow(CloudBaseSdkError)
        expect(() => validateUploadPolicy({ cloudPath: 'a\u0001b.txt', filePath: 'ok' })).toThrow(CloudBaseSdkError)
        expect(() => validateUploadPolicy({ cloudPath: 'C:/a.txt', filePath: 'ok' })).toThrow(CloudBaseSdkError)
    })

    it('MIME 大小写与参数不影响白名单匹配', () => {
        const config = { allowedMimeTypes: ['image/png'] }

        expect(() => validateUploadPolicy({
            cloudPath: 'a.png', mimeType: 'Image/PNG; charset=binary',
        }, config)).not.toThrow()
    })

    it('负大小、缺失大小与非法上限被拒绝', () => {
        expect(() => validateUploadPolicy({ cloudPath: 'a.txt', size: -1 })).toThrow(CloudBaseSdkError)
        expect(() => validateUploadPolicy({ cloudPath: 'a.txt', filePath: { filePath: '/tmp/a' } }))
            .toThrow(CloudBaseSdkError)
        expect(() => validateUploadPolicy({ cloudPath: 'a.txt', size: 1 }, { maxFileSize: -1 }))
            .toThrow(CloudBaseSdkError)
    })

    it('云函数选项保留 query/search，连接器方法允许空白', () => {
        expect(sanitizeFunctionOptions({ name: 'fn', query: { a: 1 }, search: 'x' }))
            .toEqual({ name: 'fn', query: { a: 1 }, search: 'x' })
        expect(validateConnectorMethod(' GET ')).toBe('get')
    })
})
