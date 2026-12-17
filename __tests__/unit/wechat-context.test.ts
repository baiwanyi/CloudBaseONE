/**
 * 小程序调用上下文单元测试：从官方上下文读取 OPENID / APPID / UNIONID 与字段收窄。
 * 复用约定：通过测试桩的 setMockCloudbaseContext 注入上下文，不访问真实微信环境；
 * 通过 getCloudbaseContextCalls 断言入口第二个参数被原样转发给官方 SDK。
 * 关键约束：缺失或非字符串字段回落为空串；未注入微信上下文时不得回传其他环境变量。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { getCloudbaseContextCalls, resetMockSdk, setMockCloudbaseContext } from '../stubs/js-sdk'
import { getWechatMiniContext } from '../../sdk/core/wechat-context'

beforeEach(() => {
    resetMockSdk()
})

describe('小程序调用上下文', () => {
    it('从官方上下文读取 OPENID / APPID / UNIONID', () => {
        setMockCloudbaseContext({
            WX_OPENID: 'openid-1',
            WX_APPID: 'wx-app-1',
            WX_UNIONID: 'union-1',
            TENCENTCLOUD_SECRETID: 'secret-id',
        })

        expect(getWechatMiniContext()).toEqual({
            openId: 'openid-1',
            appId: 'wx-app-1',
            unionId: 'union-1',
        })
    })

    it('缺失或非字符串字段回落为空串', () => {
        setMockCloudbaseContext({ WX_OPENID: 'openid-1', WX_UNIONID: 123 })

        expect(getWechatMiniContext()).toEqual({ openId: 'openid-1', appId: '', unionId: '' })
    })

    it('把云函数入口第二个参数原样传给官方 SDK 上下文合并', () => {
        setMockCloudbaseContext({ WX_OPENID: 'openid-1' })
        const runtimeContext = { request_id: 'req-1', environment: '{"WX_OPENID":"openid-1"}' }

        expect(getWechatMiniContext(runtimeContext)).toEqual({ openId: 'openid-1', appId: '', unionId: '' })
        expect(getCloudbaseContextCalls()).toEqual([runtimeContext])
    })

    it('未注入微信上下文时返回空身份且不泄漏其他环境变量', () => {
        setMockCloudbaseContext({ TENCENTCLOUD_SECRETID: 'secret-value' })

        const identity = getWechatMiniContext()

        expect(identity).toEqual({ openId: '', appId: '', unionId: '' })
        expect(JSON.stringify(identity)).not.toContain('secret-value')
    })

    it('平台对象形态的 environment 序列化后再交给官方解析，并丢弃无关字段', () => {
        setMockCloudbaseContext({ WX_OPENID: 'openid-1' })
        const runtimeContext = {
            memory_limit_in_mb: 256,
            environment: { WX_OPENID: 'openid-1' },
            extraField: 'drop-me',
        }

        expect(getWechatMiniContext(runtimeContext)).toEqual({ openId: 'openid-1', appId: '', unionId: '' })
        expect(getCloudbaseContextCalls()).toEqual([
            { memory_limit_in_mb: 256, environment: '{"WX_OPENID":"openid-1"}' },
        ])
    })

    it('非对象 context 不传官方参数并回退进程环境', () => {
        setMockCloudbaseContext({ WX_OPENID: 'openid-2' })

        expect(getWechatMiniContext('not-an-object')).toEqual({ openId: 'openid-2', appId: '', unionId: '' })
        expect(getCloudbaseContextCalls()).toEqual([undefined])
    })
})
