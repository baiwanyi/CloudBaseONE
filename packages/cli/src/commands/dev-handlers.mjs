/**
 * dev 命令的路由加载、请求处理与热重载装配。
 * 复用约定：配置加载器、运行时适配层与路由表都由 dev.mjs 注入，本模块不自行解析函数目录；
 * 日志一律走 CLI 的 log/logError，保持 --json 下 stdout 只有结果对象的契约。
 * 关键约束：路由表必须原位替换（splice），否则已创建的 server 回调持有旧引用；
 * 热重载按 300ms 防抖且串行执行，失败时保留旧路由，不中断调试。
 */
import { watch } from 'node:fs'
import path from 'node:path'
import { loadFunctionMain } from '../lib/bundle.mjs'
import { functionsRoot, log, logError } from '../lib/context.mjs'
import { CliError, EXIT } from '../lib/errors.mjs'

/** 连续文件变更合并为一次重载的防抖间隔 */
const RELOAD_DEBOUNCE_MS = 300

/**
 * 创建路由加载器：打包并加载全部函数，结果原位替换路由表。
 * @param {{ ctx: object, names: readonly string[], httpRoutes: object[], eventOnly: string[], outDir: string,
 *   loadFunctionConfig: (dir: string, name: string) => object }} deps 依赖注入
 * @returns {() => Promise<void>} 加载并替换路由表的函数
 */
export function createRouteLoader({ ctx, names, httpRoutes, eventOnly, outDir, loadFunctionConfig }) {
    return async () => {
        const nextHttp = []
        const nextEvent = []
        for (const name of names) {
            const functionDir = path.join(functionsRoot, name)
            const config = loadFunctionConfig(functionDir, name)
            if (!config.isWeb) {
                nextEvent.push(name)
                continue
            }
            const module = await loadFunctionMain(ctx, { functionDir, name, outDir })
            if (typeof module.main !== 'function') {
                throw new CliError(`${name}/index.ts 未导出 main 函数`, EXIT.CONFIG, 'E_CONFIG')
            }
            nextHttp.push({ name, prefix: config.routePath, main: module.main })
        }
        httpRoutes.splice(0, httpRoutes.length, ...nextHttp)
        eventOnly.splice(0, eventOnly.length, ...nextEvent)
    }
}

/**
 * 创建请求处理器：最长前缀匹配 http 路由，转换事件、调用函数并写回响应。
 * @param {{ ctx: object, runtime: object, httpRoutes: object[] }} deps 依赖注入
 * @returns {(request: object, response: object) => Promise<void>} 请求处理函数
 */
export function createRequestHandler({ ctx, runtime, httpRoutes }) {
    return async (request, response) => {
        const startedAt = Date.now()
        const method = request.method ?? 'GET'
        const rawUrl = request.url === undefined || request.url === '' ? '/' : request.url
        const pathname = rawUrl.split('?')[0] ?? '/'
        const route = httpRoutes
            .filter((item) => pathname === item.prefix || pathname.startsWith(`${item.prefix}/`))
            .sort((left, right) => right.prefix.length - left.prefix.length)[0]
        if (route === undefined) {
            response.statusCode = 404
            response.setHeader('Content-Type', 'application/json; charset=utf-8')
            response.end(JSON.stringify({
                ok: false,
                error: { code: 'NOT_FOUND', message: `本地网关未匹配到函数路由：${pathname}` },
            }))
            log(ctx, `[dev] ${method} ${pathname} → 404 未匹配（${String(Date.now() - startedAt)}ms）`)
            return
        }
        try {
            const event = await runtime.toHttpEvent(request)
            const result = await route.main(event)
            runtime.writeResponse(response, result)
            log(
                ctx,
                `[dev] ${event.httpMethod} ${pathname} → ${route.name} ${String(result.statusCode)}（${String(Date.now() - startedAt)}ms）`,
            )
        } catch (error) {
            if (response.destroyed || response.writableEnded) {
                return
            }
            response.statusCode = 500
            response.setHeader('Content-Type', 'application/json; charset=utf-8')
            response.end(JSON.stringify({
                ok: false,
                error: {
                    code: 'DEV_ADAPTER_ERROR',
                    message: '本地适配层处理失败，请查看终端日志',
                },
            }))
            logError(`[dev] ${method} ${pathname} 适配层异常：${error instanceof Error ? error.stack ?? error.message : String(error)}`)
        }
    }
}

/**
 * 装配热重载：变更防抖、串行重载、失败保留旧路由，并在 SIGINT 时关闭监听器。
 * @param {{ reload: () => Promise<void>, targets: readonly string[] }} deps 依赖注入
 * @returns {void}
 */
export function setupHotReload({ reload, targets }) {
    let pending = null
    let isReloading = false
    let hasQueuedReload = false
    const runReload = async () => {
        if (isReloading) {
            hasQueuedReload = true
            return
        }
        isReloading = true
        try {
            do {
                hasQueuedReload = false
                await reload()
            } while (hasQueuedReload)
        } catch (error) {
            logError(`[dev] 重载失败（保留旧路由）：${error instanceof Error ? error.message : String(error)}`)
        } finally {
            isReloading = false
        }
    }
    const onChanged = () => {
        if (pending !== null) {
            clearTimeout(pending)
        }
        pending = setTimeout(() => {
            pending = null
            void runReload()
        }, RELOAD_DEBOUNCE_MS)
    }
    // fs.watch 只接受单个路径：函数目录与框架源码各起一个监听
    const watchers = targets.map((target) => watch(target, { recursive: true }, onChanged))
    process.on('SIGINT', () => {
        for (const watcher of watchers) {
            watcher.close()
        }
    })
}
