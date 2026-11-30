/**
 * 中间件自有错误类型：仅表达「请求输入不合法」这一通用语义。
 * 复用约定：解析层（JSON 形状、分页参数）只抛 HttpInputError，不依赖任何业务错误类型；
 * 业务在 normalizeError 中把它映射为自己的 400 响应，从而保持错误码与文案口径不变。
 * 关键约束：消息由中间件生成并可回显给客户端，不得包含请求体原文、令牌或环境变量取值。
 */

/** 请求输入非法：默认 HTTP 400，业务可传 413 等状态以保留体积超限语义 */
export class HttpInputError extends Error {
    public readonly status: number

    public constructor(message: string, status = 400) {
        super(message)
        this.name = 'HttpInputError'
        this.status = status
    }
}
