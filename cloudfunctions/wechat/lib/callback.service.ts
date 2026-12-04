/**
 * 微信回调服务：服务器配置验证、消息验签解密、事件幂等落库与关键字被动回复。
 * 复用约定：协议解析与加解密来自 wechat-mp；规则匹配委托 reply.service，存储委托 store。
 * 关键约束：回调必须在 5 秒内响应，因此禁止在链路内下载素材或调用第三方；
 * 同一 MsgId 只处理一次，重复推送直接返回 success；安全模式回复必须按同一密钥加密。
 */
import { CALLBACK_WINDOW_LIMIT, CALLBACK_WINDOW_MS, CALLBACK_WINDOW_SECONDS, EVENT_RETENTION_MS, WECHAT_COLLECTIONS } from './constants'
import { MESSAGES } from './messages'
import { matchReply } from './reply.service'
import { rawResult, WechatRequestError, type WechatPayload } from './response'
import { getStore } from './store'
import type { DispatchResult } from '../../../packages/runtime/src/middleware'
import type { AccountRecord } from './account.service'
import { createWindowCounter, runSideEffectSafely, sha256Hex } from '../../../packages/runtime/src/middleware'
import {
    buildReplyXml,
    cdata,
    decryptMessage,
    encryptMessage,
    type InboundMessage,
    type MsgCryptConfig,
    parseXml,
    type ReplySpec,
    verifyMsgSignature,
    verifySignature,
} from '../../../packages/wechat-mp/src'

/** 回调鉴权参数：明文模式用 signature，安全模式用 msg_signature */
interface CallbackQuery {
    readonly signature: string | undefined
    readonly msgSignature: string | undefined
    readonly timestamp: string | undefined
    readonly nonce: string | undefined
}

/** 内容入库截断长度：保留排障所需，避免超长文本撑大文档 */
const CONTENT_MAX_LENGTH = 500

/** 单用户回复频率窗口：超限只回 success，不返回错误以免微信重试放大 */
const replyWindow = createWindowCounter({ maxEntries: 10_000 })

/** 从查询串读取鉴权参数 */
function readCallbackQuery(query: Readonly<Record<string, string>>): CallbackQuery {
    return {
        signature: query['signature'],
        msgSignature: query['msg_signature'],
        timestamp: query['timestamp'],
        nonce: query['nonce'],
    }
}

/** 校验时间戳窗口：防止重放 */
function assertTimestamp(timestamp: string | undefined): string {
    if (timestamp === undefined) {
        throw new WechatRequestError(401, 'CALLBACK_SIGNATURE_INVALID', MESSAGES.callbackSignatureInvalid)
    }
    const seconds = Number(timestamp)
    const now = Math.floor(Date.now() / 1000)
    if (!Number.isInteger(seconds) || Math.abs(now - seconds) > CALLBACK_WINDOW_SECONDS) {
        throw new WechatRequestError(401, 'CALLBACK_TIMESTAMP_INVALID', MESSAGES.callbackTimestampInvalid)
    }
    return timestamp
}

/** 读取加解密配置：明文模式只需 Token，兼容与安全模式另需 EncodingAESKey */
function cryptConfigOf(account: AccountRecord): MsgCryptConfig {
    if (account.token.length === 0) {
        throw new WechatRequestError(400, 'CALLBACK_NOT_CONFIGURED', '该账号尚未配置服务器 Token')
    }
    if (account.msgMode !== 'plain' && account.encodingAesKey.length === 0) {
        throw new WechatRequestError(400, 'CALLBACK_NOT_CONFIGURED', '该账号尚未配置 EncodingAESKey')
    }
    return { token: account.token, encodingAesKey: account.encodingAesKey, appid: account.appid }
}

/** 服务器配置验证：校验签名后原样返回 echostr */
export function handleVerify(
    account: AccountRecord,
    query: Readonly<Record<string, string>>,
): DispatchResult<WechatPayload> {
    const config = cryptConfigOf(account)
    const { signature, timestamp, nonce } = readCallbackQuery(query)
    const echostr = query['echostr']
    if (signature === undefined || echostr === undefined) {
        throw new WechatRequestError(401, 'CALLBACK_SIGNATURE_INVALID', MESSAGES.callbackSignatureInvalid)
    }
    const checkedAt = assertTimestamp(timestamp)
    if (!verifySignature(config, signature, checkedAt, nonce ?? '')) {
        throw new WechatRequestError(401, 'CALLBACK_SIGNATURE_INVALID', MESSAGES.callbackSignatureInvalid)
    }
    return rawResult(200, echostr, 'text/plain; charset=utf-8')
}

/** 解析后的消息转内部结构：缺少收发方或类型时判为非法 */
function toInbound(parsed: Readonly<Record<string, string>>): InboundMessage {
    const toUser = parsed['ToUserName'] ?? ''
    const fromUser = parsed['FromUserName'] ?? ''
    const msgType = parsed['MsgType'] ?? ''
    if (toUser.length === 0 || fromUser.length === 0 || msgType.length === 0) {
        throw new WechatRequestError(400, 'CALLBACK_BODY_INVALID', MESSAGES.callbackBodyInvalid)
    }
    const createTime = Number(parsed['CreateTime'])
    return {
        toUser,
        fromUser,
        createTime: Number.isFinite(createTime) ? createTime : 0,
        msgType,
        content: parsed['Content'] ?? '',
        msgId: parsed['MsgId'] === undefined ? null : parsed['MsgId'],
        event: parsed['Event'] === undefined ? null : parsed['Event'],
        eventKey: parsed['EventKey'] === undefined ? null : parsed['EventKey'],
        raw: parsed,
    }
}

/** 事件幂等标识：有 MsgId 用 MsgId，事件类用来源、时间与事件类型派生 */
function eventDocId(message: InboundMessage): string {
    if (message.msgId !== null && message.msgId.length > 0) return `msg_${message.msgId}`
    const digest = sha256Hex([message.fromUser, message.createTime, message.event ?? '', message.eventKey ?? ''].join('|'))
    return `evt_${digest.slice(0, 32)}`
}

/** 落库事件并返回是否首次；重复推送返回 false，调用方直接回 success */
async function recordEvent(account: AccountRecord, message: InboundMessage): Promise<boolean> {
    const now = Date.now()
    return getStore().insertDoc(WECHAT_COLLECTIONS.events, eventDocId(message), {
        account: account.alias,
        appid: account.appid,
        msgType: message.msgType,
        event: message.event,
        eventKey: message.eventKey,
        fromUser: message.fromUser,
        toUser: message.toUser,
        content: message.content.slice(0, CONTENT_MAX_LENGTH),
        contentDigest: sha256Hex(message.content).slice(0, 32),
        createTime: message.createTime,
        receivedAt: now,
        expireAt: now + EVENT_RETENTION_MS,
    })
}

/** 更新用户档案：首次建文档，之后只刷新互动时间与最近事件 */
async function touchUser(account: AccountRecord, message: InboundMessage): Promise<void> {
    const id = `${account.appid}_${message.fromUser}`
    const now = Date.now()
    const store = getStore()
    const isInserted = await store.insertDoc(WECHAT_COLLECTIONS.users, id, {
        appid: account.appid,
        openid: message.fromUser,
        firstSeenAt: now,
        lastMsgAt: now,
        lastEvent: message.event,
    })
    if (!isInserted) {
        await store.updateDoc(WECHAT_COLLECTIONS.users, id, { lastMsgAt: now, lastEvent: message.event })
    }
}

/** 决定被动回复：文本消息按内容匹配，关注事件用 subscribe 关键词匹配，其余不回复 */
async function decideReply(account: AccountRecord, message: InboundMessage): Promise<ReplySpec | null> {
    if (message.msgType === 'text') {
        const rule = await matchReply(account.alias, message.content)
        return rule === null ? null : rule.reply
    }
    if (message.event === 'subscribe') {
        const rule = await matchReply(account.alias, 'subscribe')
        return rule === null ? null : rule.reply
    }
    return null
}

/** 组装安全模式响应 XML：字段名与微信要求一致 */
function buildEncryptedReply(config: MsgCryptConfig, replyXml: string): string {
    const encrypted = encryptMessage(config, replyXml)
    return [
        '<xml>',
        `<Encrypt>${cdata(encrypted.encrypt)}</Encrypt>`,
        `<MsgSignature>${cdata(encrypted.msgSignature)}</MsgSignature>`,
        `<TimeStamp>${encrypted.timestamp}</TimeStamp>`,
        `<Nonce>${cdata(encrypted.nonce)}</Nonce>`,
        '</xml>',
    ].join('')
}

/** 验签并解密回调消息：明文与安全模式双分支，返回消息与是否加密 */
function verifyAndDecrypt(
    config: MsgCryptConfig,
    query: Readonly<Record<string, string>>,
    rawBody: string,
): { message: InboundMessage; isEncrypted: boolean } {
    const { signature, msgSignature, timestamp, nonce } = readCallbackQuery(query)
    const checkedAt = assertTimestamp(timestamp)
    const outer = parseXml(rawBody)
    const encrypt = outer['Encrypt'] ?? ''
    const isEncrypted = encrypt.length > 0
    if (isEncrypted) {
        if (msgSignature === undefined || !verifyMsgSignature(config, msgSignature, checkedAt, nonce ?? '', encrypt)) {
            throw new WechatRequestError(401, 'CALLBACK_SIGNATURE_INVALID', MESSAGES.callbackSignatureInvalid)
        }
    } else if (signature === undefined || !verifySignature(config, signature, checkedAt, nonce ?? '')) {
        throw new WechatRequestError(401, 'CALLBACK_SIGNATURE_INVALID', MESSAGES.callbackSignatureInvalid)
    }
    const plainXml = isEncrypted ? decryptMessage(config, encrypt) : rawBody
    return { message: toInbound(parseXml(plainXml)), isEncrypted }
}

/** 处理消息与事件推送：验签 → 解密 → 幂等 → 落库 → 回复 */
export async function handleEvent(
    account: AccountRecord,
    query: Readonly<Record<string, string>>,
    rawBody: string,
): Promise<DispatchResult<WechatPayload>> {
    const config = cryptConfigOf(account)
    const { message, isEncrypted } = verifyAndDecrypt(config, query, rawBody)

    // 限频先于落库：超限时不得写入事件，避免高频推送刷爆 wx_events
    const hits = replyWindow.bump(`${account.appid}:${message.fromUser}`, CALLBACK_WINDOW_MS)
    if (hits > CALLBACK_WINDOW_LIMIT) {
        return rawResult(200, 'success', 'text/plain; charset=utf-8')
    }

    const isFirst = await recordEvent(account, message)
    if (!isFirst) return rawResult(200, 'success', 'text/plain; charset=utf-8')
    await runSideEffectSafely('wechat.touchUser', () => touchUser(account, message))

    const reply = await decideReply(account, message)
    if (reply === null) return rawResult(200, 'success', 'text/plain; charset=utf-8')
    const replyXml = buildReplyXml(message, reply)
    const body = isEncrypted ? buildEncryptedReply(config, replyXml) : replyXml
    return rawResult(200, body, 'text/xml; charset=utf-8')
}
