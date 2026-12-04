/**
 * 微信公众平台域的公共契约：能力声明、凭据、消息、回复与规则的数据形状。
 * 复用约定：只声明类型与纯数据接口，不含 I/O、不读环境变量，供函数层与协议层共用。
 * 关键约束：消息与规则字段名与微信推送 XML 一一对应；回复采用判别联合，新增类型须同步渲染器。
 */
import type { CapabilityName } from './capabilities'

/** 微信接口接受的请求方法：仅 GET 与 POST 两类 */
export type WechatHttpMethod = 'GET' | 'POST'

/** 请求体形态：无体、JSON、查询串或 multipart */
export type WechatBodyKind = 'none' | 'json' | 'query' | 'multipart'

/** 一项微信能力：接口路径与调用方式集中声明，调用方不得自行拼接 URL */
export interface CapabilitySpec {
    readonly method: WechatHttpMethod
    readonly path: string
    readonly body: WechatBodyKind
    /** 是否需要注入 access_token；凭据类接口为 false */
    readonly requiresToken: boolean
    /** 响应是否为二进制流（素材、二维码图片） */
    readonly raw?: boolean
    /** 是否返回凭据类数据（access_token / jsapi_ticket）；代理面必须拒绝 */
    readonly credential?: boolean
    readonly description: string
}

/** 入站消息：由推送 XML 解析得到，未识别字段保留在 raw 中 */
export interface InboundMessage {
    readonly toUser: string
    readonly fromUser: string
    readonly createTime: number
    readonly msgType: string
    readonly content: string
    readonly msgId: string | null
    readonly event: string | null
    readonly eventKey: string | null
    readonly raw: Readonly<Record<string, string>>
}

/** 图文条目：被动回复 news 使用 */
export interface NewsArticle {
    readonly title: string
    readonly description?: string
    readonly picUrl?: string
    readonly url: string
}

/** 被动回复载荷：判别联合，渲染器按 type 分支 */
export type ReplySpec =
    | { readonly type: 'text'; readonly content: string }
    | { readonly type: 'image'; readonly mediaId: string }
    | { readonly type: 'voice'; readonly mediaId: string }
    | { readonly type: 'video'; readonly mediaId: string; readonly title?: string; readonly description?: string }
    | {
        readonly type: 'music'
        readonly title?: string
        readonly description?: string
        readonly musicUrl: string
        readonly hqMusicUrl?: string
        readonly thumbMediaId?: string
    }
    | { readonly type: 'news'; readonly articles: readonly NewsArticle[] }
    | { readonly type: 'transfer_customer_service' }

/** 关键字匹配方式：不支持正则，规避 ReDoS */
export type ReplyMatchType = 'exact' | 'prefix' | 'contains'

/** 关键字回复规则：priority 数值小的优先，长度更长的关键词优先 */
export interface ReplyRule {
    readonly id: string
    readonly account: string
    readonly matchType: ReplyMatchType
    readonly keyword: string
    readonly reply: ReplySpec
    readonly priority: number
    readonly enabled: boolean
}

/** 加解密配置：token 与 EncodingAESKey 来自账号记录，appid 用于校验明文尾部 */
export interface MsgCryptConfig {
    readonly token: string
    readonly encodingAesKey: string
    readonly appid: string
}

/** 加密后的被动回复：字段名与微信要求的响应 XML 一致 */
export interface EncryptedReply {
    readonly encrypt: string
    readonly msgSignature: string
    readonly timestamp: string
    readonly nonce: string
}

/** 上传部件：调用方给 base64 解码后的字节，传输层负责构造 multipart */
export interface WechatUploadPart {
    readonly field: string
    readonly filename: string
    readonly contentType: string
    readonly data: Uint8Array
    /** 附加表单字段：视频永久素材的 description 等 */
    readonly extraFields?: Readonly<Record<string, string>>
}

/** 单次调用入参：参数按能力声明的 body 形态放入 JSON、查询串或 multipart */
export interface WechatCallOptions {
    readonly capability: CapabilityName
    readonly accessToken?: string | null
    readonly params?: Readonly<Record<string, unknown>>
    readonly upload?: WechatUploadPart
}

/** 调用结果：JSON 与二进制二选一 */
export interface WechatCallResult {
    readonly payload: Record<string, unknown> | null
    readonly raw: Uint8Array | null
    readonly contentType: string | null
}

/** 客户端：一个实例复用同一 baseUrl 与超时配置 */
export interface WechatClient {
    readonly call: (options: WechatCallOptions) => Promise<WechatCallResult>
}

/** 最小 fetch 契约：只依赖实际用到的入参，便于测试注入而不必伪造完整全局类型 */
export type WechatFetch = (input: string, init?: RequestInit) => Promise<Response>

/** 客户端配置：baseUrl 固定为官方域名，仅本地联调允许覆盖 */
export interface WechatClientOptions {
    readonly baseUrl: string
    readonly timeoutMs: number
    readonly fetchImpl?: WechatFetch
}
