/**
 * 被动回复渲染：把回复载荷拼成微信要求的 XML，文本统一走 CDATA。
 * 复用约定：CDATA 转义来自 protocol/xml；回复类型与字段来自 types 的判别联合。
 * 关键约束：文本回复不超过 2048 字节、图文不超过 10 条；超出直接判为非法输入，
 * 不得截断后静默发送，避免用户收到残缺内容。
 */
import { cdata } from './xml-builder'
import type { NewsArticle, ReplySpec, InboundMessage } from '../types'
import { WechatApiError } from '../errors'

/** 文本回复的字节上限：微信侧限制为 2048 字节 */
const MAX_TEXT_BYTES = 2048

/** 图文回复的条目上限 */
const MAX_ARTICLES = 10

/** 其余字段的字节上限：超长内容会被微信拒收 */
const MAX_MEDIA_ID_BYTES = 512
const MAX_TITLE_BYTES = 256
const MAX_DESCRIPTION_BYTES = 1024
const MAX_URL_BYTES = 2048

/** 构造输入类错误 */
function invalidReply(message: string): WechatApiError {
    return new WechatApiError({ code: 'REPLY_INVALID', message, kind: 'input' })
}

/** 校验字段字节长度 */
function assertBytes(value: string, max: number, label: string): void {
    if (Buffer.byteLength(value, 'utf8') > max) {
        throw invalidReply(`${label} 超过 ${max} 字节`)
    }
}

/** 渲染单个图文条目 */
function renderArticle(article: NewsArticle): string {
    assertBytes(article.title, MAX_TITLE_BYTES, '图文标题')
    assertBytes(article.description ?? '', MAX_DESCRIPTION_BYTES, '图文描述')
    assertBytes(article.picUrl ?? '', MAX_URL_BYTES, '图文图片地址')
    assertBytes(article.url, MAX_URL_BYTES, '图文链接')
    const parts = [
        `<Title>${cdata(article.title)}</Title>`,
        `<Description>${cdata(article.description ?? '')}</Description>`,
        `<PicUrl>${cdata(article.picUrl ?? '')}</PicUrl>`,
        `<Url>${cdata(article.url)}</Url>`,
    ]
    return `<item>${parts.join('')}</item>`
}

/** 按类型渲染回复正文 */
function renderBody(reply: ReplySpec): string {
    switch (reply.type) {
        case 'text': {
            assertBytes(reply.content, MAX_TEXT_BYTES, '文本回复')
            return `<Content>${cdata(reply.content)}</Content>`
        }
        case 'image':
            assertBytes(reply.mediaId, MAX_MEDIA_ID_BYTES, '图片素材 ID')
            return `<Image><MediaId>${cdata(reply.mediaId)}</MediaId></Image>`
        case 'voice':
            assertBytes(reply.mediaId, MAX_MEDIA_ID_BYTES, '语音素材 ID')
            return `<Voice><MediaId>${cdata(reply.mediaId)}</MediaId></Voice>`
        case 'video': {
            assertBytes(reply.mediaId, MAX_MEDIA_ID_BYTES, '视频素材 ID')
            assertBytes(reply.title ?? '', MAX_TITLE_BYTES, '视频标题')
            assertBytes(reply.description ?? '', MAX_DESCRIPTION_BYTES, '视频描述')
            const parts = [
                `<MediaId>${cdata(reply.mediaId)}</MediaId>`,
                `<Title>${cdata(reply.title ?? '')}</Title>`,
                `<Description>${cdata(reply.description ?? '')}</Description>`,
            ]
            return `<Video>${parts.join('')}</Video>`
        }
        case 'music': {
            assertBytes(reply.title ?? '', MAX_TITLE_BYTES, '音乐标题')
            assertBytes(reply.description ?? '', MAX_DESCRIPTION_BYTES, '音乐描述')
            assertBytes(reply.musicUrl, MAX_URL_BYTES, '音乐链接')
            assertBytes(reply.hqMusicUrl ?? '', MAX_URL_BYTES, '高清音乐链接')
            assertBytes(reply.thumbMediaId ?? '', MAX_MEDIA_ID_BYTES, '封面素材 ID')
            const parts = [
                `<Title>${cdata(reply.title ?? '')}</Title>`,
                `<Description>${cdata(reply.description ?? '')}</Description>`,
                `<MusicUrl>${cdata(reply.musicUrl)}</MusicUrl>`,
                `<HQMusicUrl>${cdata(reply.hqMusicUrl ?? reply.musicUrl)}</HQMusicUrl>`,
                `<ThumbMediaId>${cdata(reply.thumbMediaId ?? '')}</ThumbMediaId>`,
            ]
            return `<Music>${parts.join('')}</Music>`
        }
        case 'news': {
            if (reply.articles.length === 0 || reply.articles.length > MAX_ARTICLES) {
                throw invalidReply('图文回复条目数量必须在 1–10 之间')
            }
            const items = reply.articles.map(renderArticle).join('')
            return `<ArticleCount>${reply.articles.length}</ArticleCount><Articles>${items}</Articles>`
        }
        case 'transfer_customer_service':
            return '<TransInfo><KCustomerService>1</KCustomerService></TransInfo>'
        default:
            throw invalidReply('不支持的回复类型')
    }
}

/** 生成被动回复 XML：收发双方对调，CreateTime 取当前秒级时间 */
export function buildReplyXml(
    message: InboundMessage,
    reply: ReplySpec,
    now: number = Math.floor(Date.now() / 1000),
): string {
    if (!Number.isInteger(now) || now <= 0) throw invalidReply('回复时间不合法')
    const header = [
        `<ToUserName>${cdata(message.fromUser)}</ToUserName>`,
        `<FromUserName>${cdata(message.toUser)}</FromUserName>`,
        `<CreateTime>${now}</CreateTime>`,
        `<MsgType>${cdata(reply.type)}</MsgType>`,
    ].join('')
    return `<xml>${header}${renderBody(reply)}</xml>`
}
