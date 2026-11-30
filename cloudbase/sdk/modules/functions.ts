/**
 * 云函数与 APIs 连接器服务：callFunction、模板消息、上下文解析与 HTTP 连接器调用。
 * 复用约定：底层调用经 withRetry 包装，结果按白名单字段归一化返回。
 * 关键约束：callFunction 写操作不自动重试；APIs 连接器缺失或方法不支持时抛明确错误。
 */
import type { CloudBaseApp } from '../core'
import type {
    CallApiOptions,
    CallFunctionOptions,
    CallFunctionResponse,
    ParseContextResult,
    SendTemplateNotificationOptions,
    SendTemplateNotificationParams,
    SendTemplateNotificationResult,
} from '../types'
import { CloudBaseSdkError, invokeMethod, isFunction, isRecord, withRetry } from '../core'

/** 云函数服务门面 */
export class FunctionService {
    private readonly app: CloudBaseApp

    constructor(app: CloudBaseApp) {
        this.app = app
    }

    /**
     * 调用云函数（对齐官方 callFunction）。
     * @param options 调用选项（name/data/type/method/path/header/parse/callback）
     * @returns 归一化后的执行结果
     */
    async callFunction<T = unknown>(options: CallFunctionOptions): Promise<CallFunctionResponse<T>> {
        const invoke = (): Promise<unknown> => Promise.resolve(this.app.raw.callFunction({
            name: options.name,
            ...(options.data !== undefined ? { data: options.data } : {}),
            ...(options.type ? { type: options.type } : {}),
            ...(options.method ? { method: options.method } : {}),
            ...(options.path ? { path: options.path } : {}),
            ...(options.header ? { header: options.header } : {}),
            ...(options.parse ? { parse: options.parse } : {}),
        }))
        const result = options.retry ? await withRetry(invoke) : await invoke()
        const raw: unknown = result
        const record = isRecord(raw) ? raw : {}
        const payload = record['result']
        const response: CallFunctionResponse<T> = {
            ...(typeof record['code'] === 'string' ? { code: record['code'] } : {}),
            ...(typeof record['message'] === 'string' ? { message: record['message'] } : {}),
            ...(payload !== undefined ? { result: payload as T } : {}),
            ...(typeof record['requestId'] === 'string' ? { requestId: record['requestId'] } : {}),
        }
        // 官方 Node SDK 支持回调风格；此处与 Promise 风格并存，回调异常不影响返回结果
        if (options.callback !== undefined) {
            try {
                options.callback(response)
            } catch {
                // 回调已拿到结果，其自身异常不应把成功的调用变成 reject
            }
        }
        return response
    }

    /**
     * 发送模板通知（仅 Node 环境可用）。
     * @param params notifyId、data 与可选 url
     * @param opts 超时等选项
     */
    async sendTemplateNotification(
        params: SendTemplateNotificationParams,
        opts?: SendTemplateNotificationOptions,
    ): Promise<SendTemplateNotificationResult> {
        const result = await this.app.raw.sendTemplateNotification(params, opts)
        return {
            ...(result.result !== undefined ? { result: result.result } : {}),
            ...(result.requestId !== undefined ? { requestId: result.requestId } : {}),
        }
    }

    /** 解析云函数 context（未初始化时返回空对象） */
    parseContext(context: Record<string, unknown>): ParseContextResult {
        return this.app.parseContext(context)
    }

    /** 调用 APIs 连接器（按 method 选择快捷方法，缺失时回退 request） */
    async callApi(label: string, options: CallApiOptions): Promise<unknown> {
        const apis: unknown = this.app.raw.apis
        const connectors = isRecord(apis) ? apis : {}
        // 只允许自有属性：__proto__ / constructor 等原型键不能被当作连接器
        const connector: unknown = Object.hasOwn(connectors, label) ? connectors[label] : undefined
        if (!isRecord(connector)) {
            throw new CloudBaseSdkError('CONNECTOR_NOT_FOUND', 'functions', `APIs 连接器 "${label}" 不存在`)
        }
        const method = (options.method ?? 'post').toLowerCase()
        if (!ALLOWED_API_METHODS.has(method)) {
            throw new CloudBaseSdkError('CONNECTOR_METHOD_INVALID', 'functions', `不支持的连接器方法: ${method}`)
        }
        if (method === 'request') {
            return invokeConnector(connector, 'request', options)
        }
        const fn = connector[method]
        if (isFunction(fn)) {
            return invokeConnector(connector, method, options)
        }
        return invokeConnector(connector, 'request', options)
    }
}

/** 连接器允许的方法白名单，防止命中原型属性 */
const ALLOWED_API_METHODS = new Set(['get', 'post', 'put', 'delete', 'head', 'patch', 'request'])

/** 调用连接器上的指定方法 */
async function invokeConnector(connector: Record<string, unknown>, method: string, options: CallApiOptions): Promise<unknown> {
    return withRetry(() => Promise.resolve(invokeMethod(connector, method, [options])))
}
