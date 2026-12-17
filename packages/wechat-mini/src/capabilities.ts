/**
 * 小程序服务端接口能力白名单：一项能力对应一个官方接口路径与调用方式。
 * 复用约定：调用方只传能力名与参数，URL 由 client 按本表拼接；新增接口只改本表，
 * 能力快照形状与公众号域保持同口径，便于共用错误与令牌策略。
 * 关键约束：路径与域名不得由请求参数决定（防 SSRF 与开放代理）；requiresToken 决定是否注入凭据；
 * credential 标记凭据类接口，代理面不得直接暴露。
 */
/** 小程序接口接受的请求方法：仅 GET 与 POST 两类 */
export type MiniWechatMethod = 'GET' | 'POST'

/** 请求体形态：无体、查询串或 JSON */
export type MiniWechatBodyKind = 'none' | 'query' | 'json'

/** 一项小程序能力：接口路径与调用方式集中声明 */
export interface MiniCapabilitySpec {
    readonly method: MiniWechatMethod
    readonly path: string
    readonly body: MiniWechatBodyKind
    /** 是否需要注入 access_token；凭据类接口为 false */
    readonly requiresToken: boolean
    /** 响应是否为二进制流（小程序码、二维码图片） */
    readonly raw?: boolean
    /** 是否返回凭据类数据（access_token）；代理面必须拒绝 */
    readonly credential?: boolean
    readonly description: string
}

/** 能力表：键为稳定能力名，值为接口声明 */
const CAPABILITY_TABLE = {
    'token.normal': {
        method: 'GET',
        path: '/cgi-bin/token',
        body: 'query',
        requiresToken: false,
        credential: true,
        description: '获取接口调用凭据',
    },
    'token.stable': {
        method: 'POST',
        path: '/cgi-bin/stable_token',
        body: 'json',
        requiresToken: false,
        credential: true,
        description: '获取稳定版接口调用凭据',
    },
    'security.msgSecCheck': {
        method: 'POST',
        path: '/wxa/msg_sec_check',
        body: 'json',
        requiresToken: true,
        description: '文本内容安全检测',
    },
    'security.mediaCheckAsync': {
        method: 'POST',
        path: '/wxa/media_check_async',
        body: 'json',
        requiresToken: true,
        description: '异步媒体内容安全检测',
    },
    'message.subscribe.send': {
        method: 'POST',
        path: '/cgi-bin/message/subscribe/send',
        body: 'json',
        requiresToken: true,
        description: '发送订阅消息',
    },
    'message.custom.send': {
        method: 'POST',
        path: '/cgi-bin/message/custom/send',
        body: 'json',
        requiresToken: true,
        description: '发送客服消息',
    },
    'message.custom.typing': {
        method: 'POST',
        path: '/cgi-bin/message/custom/typing',
        body: 'json',
        requiresToken: true,
        description: '发送客服输入状态',
    },
    'wxacode.getUnlimited': {
        method: 'POST',
        path: '/wxa/getwxacodeunlimit',
        body: 'json',
        requiresToken: true,
        raw: true,
        description: '获取不限制的小程序码',
    },
    'wxacode.get': {
        method: 'POST',
        path: '/wxa/getwxacode',
        body: 'json',
        requiresToken: true,
        raw: true,
        description: '获取小程序码',
    },
    'urlscheme.generate': {
        method: 'POST',
        path: '/wxa/generatescheme',
        body: 'json',
        requiresToken: true,
        description: '生成小程序 URL Scheme',
    },
    'urllink.generate': {
        method: 'POST',
        path: '/wxa/generate_urllink',
        body: 'json',
        requiresToken: true,
        description: '生成小程序 URL Link',
    },
} as const satisfies Record<string, MiniCapabilitySpec>

/** 能力名联合类型：客户端只接受该联合中的键 */
export type MiniCapabilityName = keyof typeof CAPABILITY_TABLE

/** 全部能力名：用于文档与自检 */
export function listMiniCapabilityNames(): readonly MiniCapabilityName[] {
    return Object.keys(CAPABILITY_TABLE) as MiniCapabilityName[]
}

/** 按名称取能力声明：未登记返回 null，绝不按调用方提供的路径透传 */
export function getMiniCapability(name: string): MiniCapabilitySpec | null {
    if (!Object.prototype.hasOwnProperty.call(CAPABILITY_TABLE, name)) return null
    return CAPABILITY_TABLE[name as MiniCapabilityName]
}

/** 类型守卫：把外部字符串收窄为能力名，供路由在调用前校验 */
export function isMiniCapabilityName(name: string): name is MiniCapabilityName {
    return Object.prototype.hasOwnProperty.call(CAPABILITY_TABLE, name)
}
