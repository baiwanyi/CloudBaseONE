/**
 * 请求体体积守卫：解析前用 Content-Length 预检，再以解码后的实际字节数复核。
 * 复用约定：以工厂函数接收业务注入的上限（字节数），返回标准 HttpGuard，业务注册到守卫链
 * 首位即可；错误统一抛 HttpInputError，由业务错误归一映射为 400/413。
 * 关键约束：Content-Length 只是早期拒绝信号，缺失或非法时不单独拒绝，只依赖实际字节数；
 * 上限必须在任何 JSON 解析之前生效，避免大包进入解析阶段打爆实例内存。
 */
import type { HttpGuard } from '../middleware-chain'
import { HttpInputError } from '../errors'

/**
 * 创建体积守卫。
 * 参数 maxBytes 由业务从配置注入（如 CLOUDBASE_MAX_BODY_BYTES），可传函数延迟读取，
 * 避免模块加载期就要求配置就绪；中间件自身不读取环境变量。
 */
export function createBodySizeGuard<TScope>(maxBytes: number | (() => number)): HttpGuard<TScope> {
    return (request): void => {
        const limit = typeof maxBytes === 'function' ? maxBytes() : maxBytes
        const declared = request.headers['content-length']
        if (declared !== undefined) {
            const parsed = Number(declared)
            if (Number.isFinite(parsed) && parsed > limit) {
                throw new HttpInputError(`请求体超过 ${Math.floor(limit / 1024)} KB 上限`, 413)
            }
        }
        if (request.bodyBytes > limit) {
            throw new HttpInputError(`请求体超过 ${Math.floor(limit / 1024)} KB 上限`, 413)
        }
    }
}
