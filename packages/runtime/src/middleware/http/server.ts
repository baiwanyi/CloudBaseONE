/**
 * Node HTTP 适配层：把 SCF Web 函数的 IncomingMessage 归一为平台事件形状，
 * 复用既有 createHttpFunction 入口，使同一份业务代码同时支持事件调用与 HTTP 直连。
 * 复用约定：只依赖 node:http 与同目录类型，不感知业务包络、不注入配置；
 * 请求体、头、路径归一规则与平台事件保持一致，业务侧无需感知两种入口的差异。
 * 关键约束：请求体有硬上限，超限直接断开；path 与 query 必须拆开填充，否则中间件取不到
 * 查询参数；来源 IP 只从 socket 取，绝不采信客户端可伪造的转发头；
 * 适配层自身异常也必须经 renderResponse 输出，否则会缺失整套安全响应头；异常响应复用共享
 * internalEnvelope 构造六字段包络，只回固定文案，不回显原始错误文本。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { isValidHeaderName, isValidHeaderValue, renderResponse } from './response'
import type { HttpEvent, HttpResponse } from './types'
import { internalEnvelope } from '../../shared/envelope'

/** 请求体硬上限：8 MiB，略高于业务默认 5.5 MiB，避免在网络层先行截断 */
const MAX_REQUEST_BYTES = 8 * 1024 * 1024

/** Web 函数监听端口：SCF 约定 9000，硬编码以保持中间件零环境变量依赖 */
const DEFAULT_PORT = 9000

/** 单次请求的处理入口：与云函数事件入口同签名 */
type HttpEntry = (event: unknown) => Promise<HttpResponse>

/** 请求体超过适配层上限：区别于普通异常，需回 413 而不是 500 */
class RequestBodyTooLargeError extends Error {
    public constructor() {
        super('请求体超过适配层上限')
        this.name = 'RequestBodyTooLargeError'
    }
}

/** 读取完整请求体：超过上限回 413，不直接断开连接 */
function readRequestBody(request: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = []
        let total = 0
        let isSettled = false
        function cleanup(): void {
            request.removeListener('data', onData)
            request.removeListener('end', onEnd)
            request.removeListener('error', onError)
            request.removeListener('close', onClose)
        }
        function settle(finish: () => void): void {
            if (isSettled) return
            isSettled = true
            cleanup()
            finish()
        }
        function fail(error: Error): void {
            settle(() => reject(error))
        }
        function onData(chunk: Buffer): void {
            if (isSettled) return
            total += chunk.length
            if (total > MAX_REQUEST_BYTES) {
                fail(new RequestBodyTooLargeError())
                request.resume()
                return
            }
            chunks.push(chunk)
        }
        function onEnd(): void {
            settle(() => resolve(Buffer.concat(chunks)))
        }
        function onError(error: Error): void {
            fail(error)
        }
        function onClose(): void {
            fail(new Error('请求连接提前关闭'))
        }
        request.on('data', onData)
        request.on('end', onEnd)
        request.on('error', onError)
        request.on('close', onClose)
    })
}

/** 归一化请求头：只保留字符串值，数组值按 HTTP 语义用逗号连接 */
function normalizeRequestHeaders(request: IncomingMessage): Record<string, string> {
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(request.headers)) {
        if (typeof value === 'string') {
            headers[key] = value
        } else if (Array.isArray(value)) {
            headers[key] = value.join(', ')
        }
    }
    return headers
}

/** 拆解 URL：path 与 query 分开填充，与平台事件的字段语义对齐 */
function splitRequestUrl(url: string): { path: string; query: Record<string, string> } {
    const separator = url.indexOf('?')
    const rawPath = separator < 0 ? url : url.slice(0, separator)
    const rawQuery = separator < 0 ? '' : url.slice(separator + 1)
    const query: Record<string, string> = {}
    if (rawQuery.length > 0) {
        for (const [key, value] of new URLSearchParams(rawQuery)) {
            query[key] = value
        }
    }
    return { path: rawPath === '' ? '/' : rawPath, query }
}

/** 把 Node 请求转为平台事件形状（本地网关复用同一份归一，保证本地与云端同源） */
export async function toHttpEvent(request: IncomingMessage): Promise<HttpEvent> {
    const { path, query } = splitRequestUrl(request.url === undefined || request.url === '' ? '/' : request.url)
    const body = await readRequestBody(request)
    return {
        httpMethod: (request.method ?? 'GET').toUpperCase(),
        path,
        headers: normalizeRequestHeaders(request),
        queryString: query,
        body: body.length === 0 ? null : body.toString('utf8'),
        isBase64Encoded: false,
        requestContext: { remoteAddress: request.socket.remoteAddress ?? '' },
    }
}

/** 写回业务响应：先校验全部头，避免部分写入污染 500 兜底响应 */
export function writeResponse(response: ServerResponse, result: HttpResponse): void {
    const entries = Object.entries(result.headers)
    for (const [key, value] of entries) {
        if (!isValidHeaderName(key) || !isValidHeaderValue(value)) {
            throw new Error('响应头不合法')
        }
    }
    response.statusCode = result.statusCode
    const applied: string[] = []
    try {
        for (const [key, value] of entries) {
            response.setHeader(key, value)
            applied.push(key)
        }
        response.end(result.isBase64Encoded ? Buffer.from(result.body, 'base64') : result.body)
    } catch (error) {
        for (const key of applied) response.removeHeader(key)
        throw error
    }
}

/** 处理一次请求：适配 → 调用 → 写回；适配层自身的异常经统一出口降级为 500 */
async function handleRequest(request: IncomingMessage, response: ServerResponse, entry: HttpEntry): Promise<void> {
    try {
        const event = await toHttpEvent(request)
        writeResponse(response, await entry(event))
    } catch (error) {
        if (response.destroyed || response.writableEnded) return
        const isTooLarge = error instanceof RequestBodyTooLargeError
        const status = isTooLarge ? 413 : 500
        const message = isTooLarge ? '请求体超过适配层上限' : '请求处理失败'
        writeResponse(response, renderResponse(status, internalEnvelope('', message, { attempts: 0, durationMs: 0 })))
    }
}

/**
 * 启动 HTTP 服务：SCF Web 函数固定监听 0.0.0.0:9000，不读取环境变量（端口由调用方显式注入）。
 * 返回 Server 实例，便于测试中主动关闭。
 */
export function startHttpServer(entry: HttpEntry, port = DEFAULT_PORT): Server {
    const server = createServer((request, response) => {
        void handleRequest(request, response, entry)
    })
    // 慢速连接超时：避免只发零星字节的请求长期占用 socket 与请求体缓冲
    server.setTimeout(30_000, (socket) => socket.destroy())
    server.listen(port, '0.0.0.0', () => {
        console.log(`[server] listening on 0.0.0.0:${String(port)}`)
    })
    return server
}
