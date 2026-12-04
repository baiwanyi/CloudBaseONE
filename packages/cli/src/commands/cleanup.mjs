/**
 * 云端一次性清理命令：删除环境内全部云函数或全部 NoSQL 集合。
 * 复用约定：tcb 调用协议收敛到 lib/tcb-cli，预览与删除流程收敛到 lib/cleanup-runner；
 * 本文件只保留云端清单解析、删除动作与子命令分派。
 * 关键约束：删除云函数前先删其关联的网关路由，避免流量打到已删函数；逐项删除、
 * 任一项失败即中止；--json 下 stdout 只输出一个结果对象，不回显凭据。
 */
import { createCleanup } from '../lib/cleanup-runner.mjs'
import { CliError, EXIT } from '../lib/errors.mjs'
import { readCloudError, readTcbJson, runTcb } from '../lib/tcb-cli.mjs'

/** 列出云端全部云函数名 */
function listFunctions(envId) {
    const payload = readTcbJson(runTcb(envId, ['fn', 'list', '--json']), '列出云函数')
    const names = payload?.data?.Functions
    if (!Array.isArray(names)) {
        throw new CliError('云函数清单格式不符', EXIT.FAILURE, 'E_CLOUD')
    }
    return names
        .map((item) => item?.FunctionName)
        .filter((name) => typeof name === 'string' && name.length > 0)
}

/** 从 routes list 输出中筛出指向指定函数的路由：纯函数便于单测 */
export function routesForFunction(payload, functionName) {
    const domains = payload?.data?.Domains
    if (!Array.isArray(domains)) {
        throw new CliError('路由清单格式不符', EXIT.FAILURE, 'E_CLOUD')
    }
    const routes = []
    for (const domain of domains) {
        const domainName = domain?.Domain
        if (typeof domainName !== 'string' || !Array.isArray(domain.Routes)) continue
        for (const route of domain.Routes) {
            if (route?.UpstreamResourceName !== functionName) continue
            if (typeof route?.Path !== 'string') continue
            routes.push({ domain: domainName, path: route.Path })
        }
    }
    return routes
}

/** 列出指向指定函数的路由：域名 + 路径，供删除函数时同步清理 */
function listRoutesForFunction(envId, functionName) {
    const payload = readTcbJson(runTcb(envId, ['routes', 'list', '--json']), '列出路由')
    return routesForFunction(payload, functionName)
}

/** 删除单条路由：先删路由再删函数，避免流量打到已删函数 */
function deleteRoute(envId, route) {
    const result = runTcb(envId, ['routes', 'delete', route.domain, '-p', route.path])
    if (result.status !== 0) {
        throw new CliError(`删除路由 ${route.domain}${route.path} 失败：${readCloudError(result)}`, EXIT.FAILURE, 'E_CLOUD')
    }
}

/** 删除云函数及其关联路由 */
function deleteFunctionWithRoutes(envId, name) {
    const routes = listRoutesForFunction(envId, name)
    for (const route of routes) deleteRoute(envId, route)
    deleteFunction(envId, name)
    return routes.map((route) => `路由 ${route.domain}${route.path}`)
}

/** 列出云端全部 NoSQL 集合名 */
function listCollections(envId) {
    const command = JSON.stringify([{
        TableName: 'cb_meta',
        CommandType: 'COMMAND',
        Command: JSON.stringify({ listCollections: 1 }),
    }])
    const payload = readTcbJson(runTcb(envId, ['db', 'nosql', 'execute', '--json', '--command', command]), '列出集合')
    const collections = payload?.data?.Collections
    if (!Array.isArray(collections)) {
        throw new CliError('集合清单格式不符', EXIT.FAILURE, 'E_CLOUD')
    }
    return collections
        .map((item) => (typeof item === 'string' ? item : item?.Name))
        .filter((name) => typeof name === 'string' && name.length > 0)
}

/** 删除单个云函数 */
function deleteFunction(envId, name) {
    const result = runTcb(envId, ['fn', 'delete', '--name', name])
    if (result.status !== 0) {
        throw new CliError(`删除云函数 ${name} 失败：${readCloudError(result)}`, EXIT.FAILURE, 'E_CLOUD')
    }
}

/** 删除单个 NoSQL 集合 */
function deleteCollection(envId, name) {
    const command = JSON.stringify([{
        TableName: name,
        CommandType: 'COMMAND',
        Command: JSON.stringify({ drop: name }),
    }])
    const result = runTcb(envId, ['db', 'nosql', 'execute', '--json', '--command', command])
    if (result.status !== 0) {
        throw new CliError(`删除集合 ${name} 失败：${readCloudError(result)}`, EXIT.FAILURE, 'E_CLOUD')
    }
    return []
}

/** 删除全部云函数：同步删除每个函数关联的网关路由 */
export const cleanupFunctions = createCleanup(
    '云函数',
    listFunctions,
    deleteFunctionWithRoutes,
    (envId, name) => listRoutesForFunction(envId, name).map((route) => `路由 ${route.domain}${route.path}`),
)

/** 删除全部 NoSQL 集合 */
export const cleanupCollections = createCleanup('集合', listCollections, deleteCollection)

/** 清理命令组：cleanup functions | cleanup collections */
export const cleanup = {
    summary: '一次性删除云端全部云函数或 NoSQL 集合（危险操作）',
    async run(ctx, { positionals, flags }) {
        const action = positionals[0]
        if (action === 'functions') {
            return cleanupFunctions.run(ctx, { positionals: positionals.slice(1), flags })
        }
        if (action === 'collections') {
            return cleanupCollections.run(ctx, { positionals: positionals.slice(1), flags })
        }
        throw new CliError('用法：cbf cleanup <functions|collections> [--yes]', EXIT.USAGE, 'E_USAGE')
    },
}
