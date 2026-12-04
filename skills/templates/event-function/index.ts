/**
 * 云函数模板：把本目录复制为 cloudfunctions/<新函数名>/ 后按 README 改名即可接入。
 * 复用约定：HTTP 编排走 cloudbase/middleware，响应包络与错误归一走 cloudbase/shared，
 * 业务逻辑放进本目录的 lib/，入口只保留「作用域 + 守卫 + 分发 + 错误映射 + 请求日志」。
 * 关键约束：入口不得直接读 process.env（配置统一经 lib/config 收口）、不得直接拼接上游 URL；
 * 错误归一必须走 createEnvelopeNormalizer，保证任何异常都能落到六字段包络。
 */
import {
    type CloudFunctionRequest,
    createHttpFunction,
    createRequestId,
    type DispatchResult,
    type ScopeSeed,
} from '../../../packages/runtime/src/middleware'
import { type Envelope, type EnvelopeMeta, failEnvelope, internalEnvelope, okEnvelope } from '../../../packages/runtime/src/shared/envelope'
import { createEnvelopeNormalizer, type NormalizedFailure } from '../../../packages/runtime/src/shared/error-normalizer'
import { createConsoleRequestLogger } from '../../../packages/runtime/src/shared/request-log'

/** 请求作用域：只放本次调用需要贯穿的字段，公共字段由工厂回填 */
interface TemplateScope {
    readonly requestId: string
    readonly startedAt: number
    clientIp: string | null
    bodyBytes: number
    bodyDigest: string
}

/** 成功响应的数据形状：按业务补充，字段变更须同步 api 契约说明 */
interface TemplateData {
    readonly pong: true
    readonly serverTime: number
}

/** 响应载荷：错误码泛型按业务收窄，无自定义错误码时用默认 string */
type TemplatePayload = Envelope<TemplateData | null>

/** 挂载前缀：与部署时的访问路径一致；不对外走 HTTP 时删除本项 */
const PATH_PREFIX = '/template'

/** 请求日志记录器：结构化单行输出；需要落库时替换为批量实现 */
const logRequest = createConsoleRequestLogger('template')

/** 创建作用域：只填中间件要求的公共字段 */
function createScope(seed: ScopeSeed): TemplateScope {
    return {
        requestId: seed.requestId,
        startedAt: seed.startedAt,
        clientIp: null,
        bodyBytes: 0,
        bodyDigest: '',
    }
}

/** 组装 meta：健康类接口不重试，只报耗时 */
function buildMeta(scope: TemplateScope): EnvelopeMeta {
    return { attempts: 0, durationMs: Date.now() - scope.startedAt }
}

/** 组装成功响应：action 为 null，六字段包络恒定 */
function okResult(scope: TemplateScope, data: TemplateData): DispatchResult<TemplatePayload> {
    return { status: 200, payload: okEnvelope<TemplateData>(scope.requestId, data, buildMeta(scope)) }
}

/** 组装路由失败：404 与 405 共用，错误码由调用方指定 */
function routeFailure(
    scope: TemplateScope,
    code: 'NOT_FOUND' | 'METHOD_NOT_ALLOWED',
    message: string,
): DispatchResult<TemplatePayload> {
    return {
        status: code === 'NOT_FOUND' ? 404 : 405,
        payload: failEnvelope<TemplateData, 'NOT_FOUND' | 'METHOD_NOT_ALLOWED'>(
            scope.requestId,
            null,
            { code, errcode: null, message, retryable: false },
            buildMeta(scope),
        ),
    }
}

/** 业务分发：单路径模板直接按路径与方法判定；端点增多时在同一函数内扩展分支 */
function dispatch(request: CloudFunctionRequest, scope: TemplateScope): Promise<DispatchResult<TemplatePayload>> {
    if (request.path !== '/ping') {
        return Promise.resolve(routeFailure(scope, 'NOT_FOUND', '路径不存在'))
    }
    if (request.method !== 'GET') {
        return Promise.resolve(routeFailure(scope, 'METHOD_NOT_ALLOWED', '该路径只接受 GET'))
    }
    return Promise.resolve(okResult(scope, { pong: true, serverTime: Date.now() }))
}

/** 兜底包络构造：异常信息只取 message，不回显堆栈 */
function fallbackFailure(error: unknown, scope: TemplateScope): NormalizedFailure<TemplatePayload> {
    const message = error instanceof Error ? error.message : '服务异常'
    return { status: 500, payload: internalEnvelope<TemplateData>(scope.requestId, message, buildMeta(scope)) }
}

/** 错误归一：无自定义错误类型时全部走兜底；有业务错误时在 mapError 中识别并映射状态码 */
const normalizeError = createEnvelopeNormalizer<TemplatePayload, TemplateScope>({
    mapError: (error, scope): NormalizedFailure<TemplatePayload> => fallbackFailure(error, scope),
    fallback: (error, scope): NormalizedFailure<TemplatePayload> => fallbackFailure(error, scope),
})

/** 云函数入口：守卫按需补充（鉴权、体积、限流），顺序即执行顺序 */
export const main = createHttpFunction<TemplateScope, TemplatePayload>({
    pathPrefix: PATH_PREFIX,
    createScope,
    createRequestId,
    dispatch,
    normalizeError,
    onCompleted: ({ scope, result, method, path }): void => {
        logRequest({
            requestId: scope.requestId,
            status: result.status,
            ok: result.payload.ok,
            durationMs: Date.now() - scope.startedAt,
            errorCode: result.payload.error?.code ?? null,
            clientIp: scope.clientIp,
            clientId: null,
            action: '',
            method,
            path,
            bodyBytes: scope.bodyBytes,
        })
    },
})

/** 统一响应出口：测试与外部调用可直接复用，与其它函数保持同一引用形态 */
export { renderResponse } from '../../../packages/runtime/src/middleware'
