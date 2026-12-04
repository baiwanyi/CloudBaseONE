/**
 * 公众号函数文案：所有对外 message 在此集中，避免同一语义出现多种表述。
 * 复用约定：路由与业务只引用常量或工厂，不内联中文串；文案均为中文且不含内部细节。
 * 关键约束：不得写入上游 errmsg、堆栈、密钥、AppID 或来源 IP 明文。
 */

/** 对外文案集合 */
export const MESSAGES = {
    notFound: '路径不存在',
    authInvalid: '管理密钥无效',
    authMissing: '缺少管理密钥',
    accountNotFound: '公众号账号不存在',
    accountDisabled: '公众号账号已停用',
    accountAppidExists: '该 AppID 已绑定其它账号别名',
    tokenUnavailable: '接口调用凭据暂不可用',
    capabilityUnknown: '未登记该微信能力',
    capabilityForbidden: '凭据类能力请走令牌管理端点',
    contentTypeInvalid: '请求必须使用 JSON 内容类型',
    callbackSignatureInvalid: '回调签名校验失败',
    callbackTimestampInvalid: '回调时间戳超出允许范围',
    callbackBodyInvalid: '回调消息格式不合法',
    replyRuleInvalid: '关键字回复规则不合法',
    rateLimited: '请求过于频繁，请稍后重试',
    internal: '公众号服务处理失败',
} as const

/** 方法不允许的文案：列出允许方法 */
export function methodNotAllowedMessage(allowed: readonly string[]): string {
    return `该路径只接受 ${allowed.join('、')}`
}
