/**
 * 本地 mock 上游：模拟 api.weixin.qq.com，可编排错误码、延迟、超时、二进制与非 JSON 响应。
 * 复用约定：集成测试通过 `WECHAT_API_ORIGIN` 把转发层指向本服务，并按路径查询调用次数。
 * 关键约束：默认对未编排的路径返回 errcode 0 的空对象；`hang` 用不响应来模拟读超时，
 * 用于验证「非幂等动作在不确定送达时不重试」。
 */
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'

/** 单个路径的响应编排 */
export interface MockRouteSpec {
    /** HTTP 状态码，默认 200 */
    readonly status?: number
    /** JSON 响应体（与 binary 互斥） */
    readonly json?: Record<string, unknown>
    /** 二进制响应体 */
    readonly binary?: Buffer
    /** Content-Type，默认 application/json */
    readonly contentType?: string
    /** 响应前的等待毫秒数 */
    readonly delayMs?: number
    /** 收到请求后不响应，用于模拟读超时 */
    readonly hang?: boolean
}

/** 一次被拦截的请求记录 */
export interface MockCallRecord {
    readonly path: string
    readonly method: string
    readonly body: string
    readonly contentType: string
}

/** mock 上游服务 */
export class MockWechat {
    private server: Server | null = null

    private readonly routes = new Map<string, MockRouteSpec>()

    private readonly calls: MockCallRecord[] = []

    private readonly counters = new Map<string, number>()

    /** 启动并返回基址（已带 http://host:port） */
    public async start(): Promise<string> {
        const server = createServer((request: IncomingMessage, response: ServerResponse) => {
            void this.handle(request, response)
        })
        this.server = server
        await new Promise<void>((resolve) => {
            server.listen(0, '127.0.0.1', resolve)
        })
        const address = server.address()
        if (address === null || typeof address === 'string') {
            throw new Error('mock 上游启动失败')
        }
        return `http://127.0.0.1:${address.port}`
    }

    /** 停止服务 */
    public async stop(): Promise<void> {
        const server = this.server
        if (server === null) {
            return
        }
        this.server = null
        await new Promise<void>((resolve, reject) => {
            server.close((error) => {
                if (error === undefined) {
                    resolve()
                    return
                }
                reject(error)
            })
        })
    }

    /** 编排某个路径的响应 */
    public setRoute(path: string, spec: MockRouteSpec): void {
        this.routes.set(path, spec)
    }

    /** 某路径被调用的次数 */
    public countOf(path: string): number {
        return this.counters.get(path) ?? 0
    }

    /** 全部调用记录 */
    public callRecords(): readonly MockCallRecord[] {
        return this.calls
    }

    /** 清空编排与计数 */
    public reset(): void {
        this.routes.clear()
        this.calls.length = 0
        this.counters.clear()
    }

    /** 处理单次请求 */
    private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = request.url ?? '/'
        const path = url.split('?')[0] ?? url
        const body = await readRequestBody(request)
        this.calls.push({
            path,
            method: request.method ?? 'GET',
            body,
            contentType: request.headers['content-type'] ?? '',
        })
        this.counters.set(path, (this.counters.get(path) ?? 0) + 1)

        const spec = this.routes.get(path)
        if (spec === undefined) {
            writeJson(response, 200, { errcode: 0, errmsg: 'ok' })
            return
        }
        if (spec.hang === true) {
            // 不结束响应：让客户端触发读超时
            return
        }
        if (spec.delayMs !== undefined && spec.delayMs > 0) {
            await new Promise<void>((resolve) => {
                setTimeout(resolve, spec.delayMs)
            })
        }
        if (spec.binary !== undefined) {
            response.writeHead(spec.status ?? 200, {
                'Content-Type': spec.contentType ?? 'image/jpeg',
                'Content-Length': String(spec.binary.length),
            })
            response.end(spec.binary)
            return
        }
        writeJson(response, spec.status ?? 200, spec.json ?? { errcode: 0, errmsg: 'ok' }, spec.contentType)
    }
}

/** 读完整个请求体 */
async function readRequestBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = []
    for await (const chunk of request) {
        if (Buffer.isBuffer(chunk)) {
            chunks.push(chunk)
        }
    }
    return Buffer.concat(chunks).toString('utf8')
}

/** 写 JSON 响应 */
function writeJson(
    response: ServerResponse,
    status: number,
    payload: Record<string, unknown>,
    contentType = 'application/json',
): void {
    const body = JSON.stringify(payload)
    response.writeHead(status, { 'Content-Type': contentType, 'Content-Length': String(Buffer.byteLength(body)) })
    response.end(body)
}
