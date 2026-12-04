/**
 * 微信公众平台域包的统一出口：能力表、HTTP 客户端、协议工具、回复匹配与令牌策略。
 * 复用约定：函数层只从本文件导入，不直接引用内部实现文件；本包不读环境变量、不访问数据库。
 * 关键约束：能力路径与域名由能力表固定，调用方无法注入任意 URL；所有失败统一为 WechatApiError。
 */
export { type CapabilityName, getCapability, isCapabilityName, listCapabilityNames } from './capabilities'
export {
    createWechatClient,
    type WechatCallOptions,
    type WechatCallResult,
    type WechatClient,
    type WechatClientOptions,
    type WechatFetch,
    type WechatUploadPart,
} from './client'
export {
    fromErrcode,
    isTokenInvalidCode,
    WechatApiError,
    type WechatApiErrorInit,
    type WechatFailureKind,
} from './errors'
export { decryptMessage, encryptMessage } from './protocol/aes-crypt'
export { buildReplyXml } from './protocol/reply'
export {
    computeMsgSignature,
    computeSignature,
    isSameSignature,
    verifyMsgSignature,
    verifySignature,
} from './protocol/signature'
export { cdata } from './protocol/xml-builder'
export { parseXml, type XmlLimits } from './protocol/xml-parser'
export { matchReplyRule } from './rules'
export {
    isTokenFresh,
    nextExpiresAt,
    refreshBackoffMs,
    TOKEN_LOCK_MS,
    TOKEN_SAFETY_MS,
} from './token'
export type {
    CapabilitySpec,
    EncryptedReply,
    InboundMessage,
    MsgCryptConfig,
    NewsArticle,
    ReplyMatchType,
    ReplyRule,
    ReplySpec,
    WechatBodyKind,
    WechatHttpMethod,
} from './types'
