/**
 * 本地调试命令：`dev` 起多函数网关，`invoke` 单次调用（Event 形态）。
 * 复用约定：event 归一与响应写回直接复用 runtime 的 server 适配层，本地与云端同源；
 * `.env` 注入与构建期同一份解析，避免「本地通过、云端失败」。
 * 关键约束：`dev` 只暴露声明了 http 触发的函数，event 形态须用 `invoke`；
 * 端口被占用自动顺延（最多 20 次）并打印实际端口；两者都必须先注入 `.env`。
 */
import { readFileSync, watch } from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFlag, readValue } from '../lib/args.mjs'
import { loadFunctionMain, loadRuntimeServer } from '../lib/bundle.mjs'
import { emit, functionsRoot, log, logError, packageRoot } from '../lib/context.mjs'
import { injectProjectEnv } from '../lib/env-inject.mjs'
import { CliError, EXIT } from '../lib/errors.mjs'
import { listFunctionNames } from '../lib/functions.mjs'

/** 默认端口与占用时的顺延次数上限 */
const DEFAULT_PORT = 3000
const MAX_PORT_ATTEMPTS = 20

/** 动态 import 包内 ESM 模块（避免在 CLI 内硬编码相对层级） */
async function importPackageModule(relativePath) {
    return import(pathToFileURL(path.join(packageRoot, relativePath)).href)
}

/**
 * 启动监听；端口被占用时顺延。
 * @param {import('node:http').Server} server
 * @param {number} startPort
 * @returns {Promise<{ port: number }>}
 */
function listenWithFallback(server, startPort) {
    return new Promise((resolve, reject) => {
        let attempt = 0
        const tryListen = (port) => {
            const onError = (error) => {
                server.removeListener('error', onError)
                if (error.code === 'EADDRINUSE' && attempt < MAX_PORT_ATTEMPTS) {
                    attempt += 1
                    tryListen(port + 1)
                    return
                }
                reject(error)
            }
            server.once('error', onError)
            server.listen(port, '127.0.0.1', () => {
                server.removeListener('error', onError)
                resolve({ port })
            })
        }
        tryListen(startPort)
    })
}

/** 本地多函数网关 */
export const dev = {
    summary: '本地多函数网关：按 function.config.ts 的 http 触发转发请求',
    async run(ctx, { flags }) {
        const only = readValue(flags, 'only')
        const requestedPort = Number(readValue(flags, 'port') ?? DEFAULT_PORT)
        if (!Number.isInteger(requestedPort) || requestedPort <= 0 || requestedPort > 65535) {
            throw new CliError('--port 必须是 1–65535 的整数', EXIT.USAGE, 'E_USAGE')
        }

        const { loadFunctionConfig } = await importPackageModule('scripts/build/lib/function-config.mjs')
        const injectedKeys = await injectProjectEnv(ctx)
        const watchEnabled = readFlag(flags, 'watch') || flags['w'] === true

        const names = listFunctionNames(packageRoot, only)
        if (names.length === 0) {
            throw new CliError(
                only === null ? 'cloudfunctions/ 下没有可加载的函数' : `函数不存在：${only}`,
                EXIT.CONFIG,
                'E_CONFIG',
            )
        }

        const outDir = path.join(ctx.root, '.cbf', 'dev')
        const runtime = await loadRuntimeServer(ctx, outDir)

        /** 已注册的 HTTP 路由：前缀匹配，最长前缀优先 */
        const httpRoutes = []
        const eventOnly = []

        /** 打包并加载全部函数，结果原位替换（首次加载与 watch 重载复用同一份逻辑） */
        async function loadRoutes() {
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
        await loadRoutes()

        async function handleRequest(request, response) {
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

        const server = createServer((request, response) => {
            void handleRequest(request, response)
        })
        const { port } = await listenWithFallback(server, requestedPort)

        log(ctx, `[dev] .env 已注入 ${injectedKeys} 个键，监听 http://127.0.0.1:${String(port)}`)
        for (const route of httpRoutes) {
            log(ctx, `  *  ${route.prefix.padEnd(18)} → ${route.name}`)
        }
        for (const name of eventOnly) {
            log(ctx, `  (event) ${name}：无 http 触发，用 cbf invoke ${name} --event '<json>' 调试`)
        }
        log(
            ctx,
            watchEnabled
                ? '[dev] 监听 cloudfunctions/ 与 packages/ 变更并自动重载；Ctrl+C 退出'
                : '[dev] 修改源码后需重启（加 -w 开启热重载）；Ctrl+C 退出',
        )

        // 热重载：变更后重新打包并原位替换路由表；失败保留旧路由，避免一次语法错误中断调试
        if (watchEnabled) {
            let pending = null
            let isReloading = false
            let hasQueuedReload = false
            const reload = async () => {
                if (isReloading) {
                    hasQueuedReload = true
                    return
                }
                isReloading = true
                try {
                    do {
                        hasQueuedReload = false
                        await loadRoutes()
                        log(ctx, `[dev] 已重载：${String(httpRoutes.length)} 个 http 函数 / ${String(eventOnly.length)} 个 event 函数`)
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
                    void reload()
                }, 300)
            }
            // fs.watch 只接受单个路径：函数目录与框架源码各起一个监听
            const watchers = [functionsRoot, path.join(packageRoot, 'packages')].map((target) =>
                watch(target, { recursive: true }, onChanged),
            )
            process.on('SIGINT', () => {
                for (const watcher of watchers) {
                    watcher.close()
                }
            })
        }

        process.on('SIGINT', () => {
            server.close(() => process.exit(EXIT.OK))
        })
        // 长驻等待信号：不 resolve，保持 CLI 进程存活
        await new Promise(() => {})
    },
}

/** 单次调用函数：用于 Event 形态与需要精确构造 event 的调试 */
export const invoke = {
    summary: '本地调用单个函数：cbf invoke <fn> --event <json 或 @文件>',
    async run(ctx, { positionals, flags }) {
        const name = positionals[0]
        if (name === undefined) {
            throw new CliError('用法：cbf invoke <函数名> --event <json 或 @文件>', EXIT.USAGE, 'E_USAGE')
        }
        const rawEvent = readValue(flags, 'event')
        if (rawEvent === null) {
            throw new CliError('必须提供 --event <json 或 @文件>', EXIT.USAGE, 'E_USAGE')
        }
        // 函数名走白名单：禁止 ../ 越界加载 cloudfunctions/ 之外的入口
        const allowedNames = listFunctionNames(packageRoot)
        if (!allowedNames.includes(name)) {
            throw new CliError(`函数不存在：${name}`, EXIT.CONFIG, 'E_CONFIG')
        }
        const functionDir = path.join(functionsRoot, name)
        let eventText = rawEvent
        if (rawEvent.startsWith('@')) {
            try {
                const eventPath = path.resolve(ctx.root, rawEvent.slice(1))
                const relativeEvent = path.relative(ctx.root, eventPath)
                if (relativeEvent === '..' || relativeEvent.startsWith(`..${path.sep}`) || path.isAbsolute(relativeEvent)) {
                    throw new CliError('@文件必须位于项目根内', EXIT.USAGE, 'E_USAGE')
                }
                eventText = readFileSync(eventPath, 'utf8')
            } catch (error) {
                throw new CliError(
                    `--event 文件读取失败：${error instanceof Error ? error.message : String(error)}`,
                    EXIT.CONFIG,
                    'E_CONFIG',
                )
            }
        }
        let event
        try {
            event = JSON.parse(eventText)
        } catch (error) {
            throw new CliError(
                `--event 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
                EXIT.USAGE,
                'E_USAGE',
            )
        }

        await injectProjectEnv(ctx)
        const outDir = path.join(ctx.root, '.cbf', 'dev')
        const module = await loadFunctionMain(ctx, { functionDir, name, outDir })
        if (typeof module.main !== 'function') {
            throw new CliError(`${name}/index.ts 未导出 main 函数`, EXIT.CONFIG, 'E_CONFIG')
        }
        const result = await module.main(event)
        const statusCode = typeof result === 'object' && result !== null && 'statusCode' in result
            ? result.statusCode
            : EXIT.OK
        const exitCode = typeof statusCode === 'number' && statusCode >= 400 ? EXIT.FAILURE : EXIT.OK
        if (ctx.json) {
            emit(ctx, { command: 'invoke', ok: exitCode === EXIT.OK, exitCode, data: result })
        } else {
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
        }
        return exitCode
    },
}
