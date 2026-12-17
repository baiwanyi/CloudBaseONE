/**
 * 小程序开放接口业务方法：内容安全检测、订阅消息、小程序码与客服消息。
 * 复用约定：令牌由 AccessTokenManager 获取，HTTP 与错误归一复用本包 client 与 wechat-mp 错误类型；
 * 入参在此完成字段白名单与非空校验，返回值收窄为业务结果，不把上游原始载荷透出。
 * 关键约束：参数校验先于取令牌与发请求，非法入参不得触发上游调用；字段只按白名单组装；
 * mediaCheckAsync 结果由微信异步推送到消息推送 URL，本方法只返回 traceId；
 * 小程序码响应必须为二进制且非空，JSON 错误响应由 client 统一抛 WechatApiError。
 */
import type { MiniWechatCallResult, MiniWechatClient } from './client'
import type { AccessTokenManager } from './token'
import { WechatApiError } from '../../wechat-mp/src/errors'

/** 内容安全场景：1 资料 2 评论 3 论坛 4 社交日志 */
export type SecCheckScene = 1 | 2 | 3 | 4

/** 内容安全建议：pass 通过 / review 人工审核 / risky 违规 */
export type SecCheckSuggest = 'pass' | 'review' | 'risky'

/** 文本内容安全检测入参 */
export interface MsgSecCheckInput {
    readonly content: string
    readonly openid: string
    readonly scene: SecCheckScene
    readonly title?: string
    readonly nickname?: string
    readonly signature?: string
}

/** 文本内容安全检测结果 */
export interface MsgSecCheckResult {
    readonly suggest: SecCheckSuggest
    readonly label: number
    readonly traceId: string
}

/** 异步媒体内容安全检测入参 */
export interface MediaCheckAsyncInput {
    /** 要检测的媒体地址：必须为 http/https URL */
    readonly mediaUrl: string
    /** 媒体类型：1 图片 2 音频 */
    readonly mediaType: 1 | 2
    readonly openid: string
    readonly scene: SecCheckScene
}

/** 异步媒体内容安全检测结果：结果经消息推送事件异步返回 */
export interface MediaCheckAsyncResult {
    readonly traceId: string
}

/** 订阅消息发送入参 */
export interface SubscribeMessageInput {
    readonly openid: string
    readonly templateId: string
    readonly data: Readonly<Record<string, { readonly value: string }>>
    readonly page?: string
    readonly state?: 'developer' | 'trial' | 'formal'
    readonly lang?: 'zh_CN' | 'en_US' | 'zh_HK' | 'zh_TW'
}

/** 不限制的小程序码入参 */
export interface UnlimitedQrcodeInput {
    readonly scene: string
    readonly page?: string
    readonly envVersion?: 'release' | 'trial' | 'develop'
    readonly width?: number
    readonly checkPath?: boolean
    readonly autoColor?: boolean
    readonly lineColor?: { readonly r: number; readonly g: number; readonly b: number }
    readonly isHyaline?: boolean
}

/** 不限制的小程序码结果：二进制图片与 Content-Type */
export interface UnlimitedQrcodeResult {
    readonly image: Uint8Array
    readonly contentType: string
}

/** 客服消息入参：文本消息或小程序卡片 */
export type CustomMessageInput =
    | { readonly type: 'text'; readonly openid: string; readonly content: string }
    | {
        readonly type: 'miniprogrampage'
        readonly openid: string
        readonly title: string
        readonly pagepath: string
        readonly thumbMediaId: string
    }

/** 小程序业务方法集合 */
export interface MiniWechatApi {
    readonly msgSecCheck: (input: MsgSecCheckInput) => Promise<MsgSecCheckResult>
    readonly mediaCheckAsync: (input: MediaCheckAsyncInput) => Promise<MediaCheckAsyncResult>
    readonly sendSubscribeMessage: (input: SubscribeMessageInput) => Promise<void>
    readonly getUnlimitedQrcode: (input: UnlimitedQrcodeInput) => Promise<UnlimitedQrcodeResult>
    readonly sendCustomMessage: (input: CustomMessageInput) => Promise<void>
}

/** 业务方法依赖：客户端与令牌管理器 */
export interface MiniWechatApiOptions {
    readonly client: MiniWechatClient
    readonly tokens: AccessTokenManager
}

/** 文本内容安全检测的最大字符数（微信 v2 接口上限） */
const MSG_SEC_CHECK_MAX_CHARS = 2_500
/** 小程序码 scene 最大可见字符数（微信接口上限） */
const QRCODE_SCENE_MAX_CHARS = 32

/** 订阅消息支持的语言 */
const SUBSCRIBE_LANGS: ReadonlySet<string> = new Set(['zh_CN', 'en_US', 'zh_HK', 'zh_TW'])
/** 订阅消息支持的小程序版本 */
const SUBSCRIBE_STATES: ReadonlySet<string> = new Set(['developer', 'trial', 'formal'])
/** 小程序码支持的版本枚举 */
const QRCODE_ENV_VERSIONS: ReadonlySet<string> = new Set(['release', 'trial', 'develop'])

/** 构造入参错误 */
function inputError(message: string): WechatApiError {
    return new WechatApiError({ code: 'WECHAT_INPUT_INVALID', message, kind: 'input' })
}

/** 构造上游响应结构错误 */
function responseError(message: string): WechatApiError {
    return new WechatApiError({ code: 'WECHAT_RESPONSE_INVALID', message, kind: 'business' })
}

/** 判断普通对象：排除 null 与数组 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 校验非空文本：全空白视为空；返回原值用于请求体 */
function requireText(value: string, label: string): string {
    if (value.trim().length === 0) {
        throw inputError(`${label}不能为空`)
    }
    return value
}

/** 校验非空文本与字符数上限（按码点计数，避免代理对被劈开） */
function requireTextLength(value: string, label: string, maxChars: number): string {
    const text = requireText(value, label)
    if (Array.from(text).length > maxChars) {
        throw inputError(`${label}不能超过 ${String(maxChars)} 个字符`)
    }
    return text
}

/** 校验内容安全场景枚举 */
function assertScene(scene: number): SecCheckScene {
    if (scene !== 1 && scene !== 2 && scene !== 3 && scene !== 4) {
        throw inputError('内容安全场景必须是 1–4')
    }
    return scene
}

/** 校验页面路径：不得为空白，且不能以 `/` 开头 */
function requirePagePath(value: string, label: string): string {
    const page = requireText(value, label)
    if (page.startsWith('/')) {
        throw inputError(`${label}不能以 / 开头`)
    }
    return page
}

/** 读取响应中的 trace_id：缺失或空串视为响应结构不合法 */
function readTraceId(payload: Record<string, unknown>): string {
    const traceId = payload['trace_id']
    if (typeof traceId !== 'string' || traceId.length === 0) {
        throw responseError('微信接口响应缺少 trace_id')
    }
    return traceId
}

/** 校验二进制响应非空 */
function readBinaryResult(result: MiniWechatCallResult): UnlimitedQrcodeResult {
    if (result.raw === null || result.raw.length === 0) {
        throw responseError('小程序码响应为空')
    }
    if (result.contentType === null || result.contentType.length === 0) {
        throw responseError('小程序码响应缺少 Content-Type')
    }
    return { image: result.raw, contentType: result.contentType }
}

/**
 * 创建小程序业务方法集合。
 * @param options 已配置的客户端与令牌管理器
 * @returns 内容安全、订阅消息、小程序码与客服消息方法
 */
export function createMiniWechatApi(options: MiniWechatApiOptions): MiniWechatApi {
    const { client, tokens } = options

    async function msgSecCheck(input: MsgSecCheckInput): Promise<MsgSecCheckResult> {
        const content = requireTextLength(input.content, '检测内容', MSG_SEC_CHECK_MAX_CHARS)
        const openid = requireText(input.openid, '用户 openid')
        const scene = assertScene(input.scene)
        const params: Record<string, unknown> = { content, version: 2, scene, openid }
        if (input.title !== undefined) params['title'] = requireText(input.title, '标题')
        if (input.nickname !== undefined) params['nickname'] = requireText(input.nickname, '昵称')
        if (input.signature !== undefined) params['signature'] = requireText(input.signature, '签名')

        const accessToken = await tokens.get()
        const response = await client.call({ capability: 'security.msgSecCheck', accessToken, params })
        if (response.payload === null) {
            throw responseError('内容检测响应缺失')
        }
        const detail = response.payload['result']
        if (!isRecord(detail)) {
            throw responseError('内容检测响应缺少 result')
        }
        const suggest = detail['suggest']
        if (suggest !== 'pass' && suggest !== 'review' && suggest !== 'risky') {
            throw responseError('内容检测建议不合法')
        }
        const label = detail['label']
        if (typeof label !== 'number' || !Number.isFinite(label)) {
            throw responseError('内容检测标签不合法')
        }
        return { suggest, label, traceId: readTraceId(response.payload) }
    }

    async function mediaCheckAsync(input: MediaCheckAsyncInput): Promise<MediaCheckAsyncResult> {
        const mediaUrl = requireText(input.mediaUrl, '媒体地址')
        if (!/^https?:\/\/\S+$/u.test(mediaUrl)) {
            throw inputError('媒体地址必须是 http/https URL')
        }
        if (input.mediaType !== 1 && input.mediaType !== 2) {
            throw inputError('媒体类型必须是 1（图片）或 2（音频）')
        }
        const openid = requireText(input.openid, '用户 openid')
        const scene = assertScene(input.scene)

        const accessToken = await tokens.get()
        const response = await client.call({
            capability: 'security.mediaCheckAsync',
            accessToken,
            params: { media_url: mediaUrl, media_type: input.mediaType, version: 2, openid, scene },
        })
        if (response.payload === null) {
            throw responseError('媒体检测响应缺失')
        }
        return { traceId: readTraceId(response.payload) }
    }

    async function sendSubscribeMessage(input: SubscribeMessageInput): Promise<void> {
        const openid = requireText(input.openid, '用户 openid')
        const templateId = requireText(input.templateId, '模板 ID')
        const entries = Object.entries(input.data)
        if (entries.length === 0) {
            throw inputError('订阅消息数据不能为空')
        }
        const data: Record<string, { value: string }> = {}
        for (const [key, item] of entries) {
            if (key.trim().length === 0) {
                throw inputError('订阅消息数据字段名不能为空')
            }
            data[key] = { value: item.value }
        }
        const params: Record<string, unknown> = { touser: openid, template_id: templateId, data }
        if (input.page !== undefined) params['page'] = requirePagePath(input.page, '跳转页面')
        if (input.state !== undefined) {
            if (!SUBSCRIBE_STATES.has(input.state)) {
                throw inputError('小程序版本不合法')
            }
            params['miniprogram_state'] = input.state
        }
        if (input.lang !== undefined) {
            if (!SUBSCRIBE_LANGS.has(input.lang)) {
                throw inputError('语言不合法')
            }
            params['lang'] = input.lang
        }

        const accessToken = await tokens.get()
        await client.call({ capability: 'message.subscribe.send', accessToken, params })
    }

    async function getUnlimitedQrcode(input: UnlimitedQrcodeInput): Promise<UnlimitedQrcodeResult> {
        const scene = requireTextLength(input.scene, 'scene', QRCODE_SCENE_MAX_CHARS)
        const params: Record<string, unknown> = { scene }
        if (input.page !== undefined) params['page'] = requirePagePath(input.page, '页面路径')
        if (input.envVersion !== undefined) {
            if (!QRCODE_ENV_VERSIONS.has(input.envVersion)) {
                throw inputError('小程序版本不合法')
            }
            params['env_version'] = input.envVersion
        }
        if (input.width !== undefined) {
            if (!Number.isInteger(input.width) || input.width < 280 || input.width > 1280) {
                throw inputError('二维码宽度必须是 280–1280 的整数')
            }
            params['width'] = input.width
        }
        if (input.checkPath !== undefined) params['check_path'] = input.checkPath
        if (input.autoColor !== undefined) params['auto_color'] = input.autoColor
        if (input.isHyaline !== undefined) params['is_hyaline'] = input.isHyaline
        if (input.lineColor !== undefined) {
            const { r, g, b } = input.lineColor
            const isValidColor = [r, g, b].every((value) => Number.isInteger(value) && value >= 0 && value <= 255)
            if (!isValidColor) {
                throw inputError('lineColor 的 r/g/b 必须是 0–255 的整数')
            }
            params['line_color'] = { r, g, b }
        }

        const accessToken = await tokens.get()
        const response = await client.call({ capability: 'wxacode.getUnlimited', accessToken, params })
        return readBinaryResult(response)
    }

    async function sendCustomMessage(input: CustomMessageInput): Promise<void> {
        const openid = requireText(input.openid, '用户 openid')
        let params: Record<string, unknown>
        switch (input.type) {
            case 'text':
                params = {
                    touser: openid,
                    msgtype: 'text',
                    text: { content: requireText(input.content, '客服消息内容') },
                }
                break
            case 'miniprogrampage':
                params = {
                    touser: openid,
                    msgtype: 'miniprogrampage',
                    miniprogrampage: {
                        title: requireText(input.title, '卡片标题'),
                        pagepath: requireText(input.pagepath, '卡片页面路径'),
                        thumb_media_id: requireText(input.thumbMediaId, '卡片封面素材 ID'),
                    },
                }
                break
            default:
                throw inputError('不支持的客服消息类型')
        }

        const accessToken = await tokens.get()
        await client.call({ capability: 'message.custom.send', accessToken, params })
    }

    return { msgSecCheck, mediaCheckAsync, sendSubscribeMessage, getUnlimitedQrcode, sendCustomMessage }
}
