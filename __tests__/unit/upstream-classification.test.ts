/**
 * 上游失败分类单元测试：熔断只对网络与限频类生效，权限与业务类必须放行。
 * 复用约定：直接调用 usage.service 导出的纯分类函数，不触发任何网络或数据库访问。
 * 关键约束：权限类（凭证/授权）属配置问题，若被计入熔断只会延长故障恢复时间；
 * 非 Error 值一律归为业务类，不得误判为网络故障。
 */
import { describe, expect, it } from 'vitest'
import { classifyUpstreamFailure } from '../../cloudfunctions/cloudbase/lib/usage.service'

describe('上游失败分类', () => {
    it('超时与 fetch 失败归为网络类', () => {
        expect(classifyUpstreamFailure(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))).toBe('network')
        expect(classifyUpstreamFailure(new Error('fetch failed'))).toBe('network')
    })

    it('上游 5xx 归为网络类', () => {
        expect(classifyUpstreamFailure(new Error('TCB DescribeEnvs HTTP 502'))).toBe('network')
        expect(classifyUpstreamFailure(new Error('TCB DescribeEnvs HTTP 500'))).toBe('network')
    })

    it('上游 4xx 与鉴权错误归为权限类', () => {
        expect(classifyUpstreamFailure(new Error('TCB DescribeEnvs HTTP 403'))).toBe('permission')
        expect(classifyUpstreamFailure(new Error('TCB DescribeEnvs 错误 AuthFailure.SignatureFailure'))).toBe('permission')
        expect(classifyUpstreamFailure(new Error('TCB DescribeEnvs 错误 UnauthorizedOperation'))).toBe('permission')
    })

    it('限频错误归为配额类', () => {
        expect(classifyUpstreamFailure(new Error('TCB DescribeEnvs 错误 RequestLimitExceeded'))).toBe('quota')
    })

    it('非 Error 与业务错误归为业务类', () => {
        expect(classifyUpstreamFailure('boom')).toBe('business')
        expect(classifyUpstreamFailure(new Error('查询环境或资源点失败'))).toBe('business')
    })
})
