/**
 * 微信小程序域包的统一出口：能力白名单、固定域名客户端与 access_token 管理。
 * 复用约定：错误类型、错误码归一与令牌策略复用 wechat-mp 的公共实现，函数层只从本文件导入；
 * 本包不读环境变量、不访问数据库，存储与加解密由调用方注入。
 * 关键约束：接口域名固定为官方 api.weixin.qq.com，路径只来自能力白名单；
 * 令牌只以密文落库，明文与上游 errmsg 不得写入日志或响应。
 */
export {
    createMiniWechatApi,
    type CustomMessageInput,
    type MediaCheckAsyncInput,
    type MediaCheckAsyncResult,
    type MiniWechatApi,
    type MiniWechatApiOptions,
    type MsgSecCheckInput,
    type MsgSecCheckResult,
    type SecCheckScene,
    type SecCheckSuggest,
    type SubscribeMessageInput,
    type UnlimitedQrcodeInput,
    type UnlimitedQrcodeResult,
} from './api'
export {
    getMiniCapability,
    isMiniCapabilityName,
    listMiniCapabilityNames,
    type MiniCapabilityName,
    type MiniCapabilitySpec,
    type MiniWechatBodyKind,
    type MiniWechatMethod,
} from './capabilities'
export {
    createMiniWechatClient,
    MINI_API_BASE_URL,
    type MiniWechatCallOptions,
    type MiniWechatCallResult,
    type MiniWechatClient,
    type MiniWechatClientOptions,
    type MiniWechatFetch,
} from './client'
export {
    createAccessTokenManager,
    type AccessTokenCodec,
    type AccessTokenManager,
    type AccessTokenManagerOptions,
    type AccessTokenState,
    type AccessTokenStore,
} from './token'
export {
    fromErrcode,
    isTokenInvalidCode,
    messageOfErrcode,
    WechatApiError,
    type WechatApiErrorInit,
    type WechatFailureKind,
} from '../../wechat-mp/src/errors'
export {
    assertCallbackTimestamp,
    computeMsgSignature,
    computeSignature,
    decryptMessage,
    decryptSignedCallback,
    encryptMessage,
    isSameSignature,
    parseXml,
    verifyMsgSignature,
    verifyPlainCallbackSignature,
    verifySignature,
    type EncryptedCallbackOptions,
    type MsgCryptConfig,
    type PlainCallbackVerifyOptions,
    type XmlLimits,
} from './callback'
export {
    isTokenFresh,
    nextExpiresAt,
    refreshBackoffMs,
    TOKEN_LOCK_MS,
    TOKEN_SAFETY_MS,
} from '../../wechat-mp/src/token'
