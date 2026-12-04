/**
 * 云端一次性清理命令：删除环境内全部云函数或全部 NoSQL 集合。
 * 复用约定：通过 tcb CLI 的数组传参调用（不经 shell），列清单与删除都走同一 tcb 入口；
 * 输出复用 CLI 的 emit/log，错误统一为 CliError 的稳定退出码。
 * 关键约束：必须显式传 `--yes` 才执行删除，否则只预览；`--dry-run` 永不删除；
 * 逐项删除、任一项失败即中止；--json 下 stdout 只输出一个结果对象，不回显凭据。
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { emit, log } from '../lib/context.mjs'
import { readFlag } from '../lib/args.mjs'
import { CliError, EXIT } from '../lib/errors.mjs'

/** tcb CLI 入口：与部署脚本使用同一份全局安装 CLI */
const TCB_CLI = path.join(process.env['APPDATA'] ?? '', 'npm', 'node_modules', '@cloudbase', 'cli', 'bin', 'tcb')

/** 调用 tcb：数组传参避免 shell 转义，stdout/stderr 均捕获 */
function runTcb(envId, args) {
    const result = spawnSync(process.execPath, [TCB_CLI, ...args, '-e', envId], {
        cwd: process.cwd(),
        encoding: 'utf8',
    })
    if (result.error !== undefined) {
        throw new CliError(`tcb 调用失败：${result.error.message}`, EXIT.FAILURE, 'E_EXEC')
    }
    return result
}

/** 解析 tcb 的 JSON 输出：CLI 成功时 stdout 是单个 JSON 对象 */
function readTcbJson(result, action) {
    let payload
    try {
        payload = JSON.parse(result.stdout)
    } catch {
        payload = null
    }
    // tcb 把诊断写进 stdout 的 error 字段，需优先提取，避免空错误文案
    if (result.status !== 0 || payload?.error !== undefined) {
        const detail = payload?.error?.message ?? result.stderr.trim()
        throw new CliError(`${action} 失败：${detail.slice(0, 200)}`, EXIT.FAILURE, 'E_CLOUD')
    }
    return payload
}

/** 读取环境 ID：必须由 .env 或外部注入，不提供硬编码默认值 */
function readEnvId(flags) {
    const flagValue = flags['env-id']
    const envId = (typeof flagValue === 'string' ? flagValue : process.env['CLOUDBASE_ENV_ID'] ?? '').trim()
    if (envId.length === 0) {
        throw new CliError('缺少环境 ID：请配置 CLOUDBASE_ENV_ID 或传 --env-id', EXIT.CONFIG, 'E_CONFIG')
    }
    return envId
}

/** 校验破坏性操作的确认标志：未传 --yes 只预览，--dry-run 永不删除 */
function confirmDestructive(ctx, flags) {
    return readFlag(flags, 'yes') && !ctx.dryRun
}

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

/** 清理执行器：先列清单，确认后逐项删除，任一项失败即中止 */
function createCleanup(kind, list, remove) {
    return {
        summary: `一次性删除云端全部${kind}（危险操作，需 --yes）`,
        async run(ctx, { flags }) {
            const envId = readEnvId(flags)
            const names = list(envId)
            const isConfirmed = confirmDestructive(ctx, flags)

            if (!isConfirmed) {
                log(ctx, `[cleanup ${kind}] 预览模式（传 --yes 才会真正删除）：`)
                for (const name of names) log(ctx, `  ${name}`)
                emit(ctx, {
                    command: `cleanup ${kind}`, ok: true, exitCode: EXIT.OK,
                    data: { envId, mode: 'preview', targets: names },
                })
                return EXIT.OK
            }

            const deleted = []
            for (const name of names) {
                remove(envId, name)
                deleted.push(name)
                log(ctx, `[cleanup ${kind}] 已删除 ${name}`)
            }
            emit(ctx, {
                command: `cleanup ${kind}`, ok: true, exitCode: EXIT.OK,
                data: { envId, mode: 'deleted', targets: deleted },
            })
            return EXIT.OK
        },
    }
}

/** 删除单个云函数 */
function deleteFunction(envId, name) {
    const result = runTcb(envId, ['fn', 'delete', '--name', name])
    if (result.status !== 0) {
        throw new CliError(`删除云函数 ${name} 失败：${readCloudError(result)}`, EXIT.FAILURE, 'E_CLOUD')
    }
}

/** 提取 tcb 失败原因：优先 JSON error.message，其次 stderr */
function readCloudError(result) {
    try {
        const payload = JSON.parse(result.stdout)
        if (typeof payload?.error?.message === 'string') return payload.error.message.slice(0, 200)
    } catch {
        // 非 JSON 输出时回退到 stderr
    }
    return result.stderr.trim().slice(0, 200)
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
}

/** 删除全部云函数 */
export const cleanupFunctions = createCleanup('云函数', listFunctions, deleteFunction)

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
