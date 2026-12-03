/**
 * 默认函数清单：只读展示框架随包分发的云函数及其同步策略。
 * 复用约定：函数枚举与配置解析复用 lib/functions 与 function-config，与 build / dev 同一套口径。
 * 关键约束：云函数源码由框架仓库维护、随包分发，消费端不再复制；本命令只读包内函数，
 * 任何要求写入消费端的操作都显式拒绝，避免产生与构建源不一致的副本。
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFlag, readValue } from '../lib/args.mjs'
import { emit, log, packageRoot } from '../lib/context.mjs'
import { CliError, EXIT } from '../lib/errors.mjs'
import { listFunctionNames } from '../lib/functions.mjs'

/**
 * 读取包内函数与同步策略。
 * @param {string} from 框架根目录
 * @param {(dir: string, name: string) => Record<string, unknown>} loadConfig 配置加载器
 */
function readSourceFunctions(from, loadConfig) {
    const names = listFunctionNames(from)
    if (names.length === 0) {
        throw new CliError(`包内没有可用函数：${path.join(from, 'cloudfunctions')}`, EXIT.CONFIG, 'E_CONFIG')
    }
    return names.map((name) => {
        const config = loadConfig(path.join(from, 'cloudfunctions', name), name)
        return { name, sync: config.sync === 'required' ? 'required' : 'optional' }
    })
}

/** 列出框架默认云函数 */
export const sync = {
    summary: '列出框架自带的云函数（随包分发，无需复制到消费端）',
    async run(ctx, { flags }) {
        const unsupported = ['to', 'functions', 'force'].filter((name) => flags[name] !== undefined)
        if (unsupported.length > 0) {
            throw new CliError(
                `sync 不支持 ${unsupported.map((name) => `--${name}`).join('、')}：云函数随包分发，无需同步到消费端`,
                EXIT.USAGE,
                'E_USAGE',
            )
        }
        const { loadFunctionConfig } = await import(
            pathToFileURL(path.join(packageRoot, 'scripts', 'build', 'lib', 'function-config.mjs')).href
        )
        const from = path.resolve(readValue(flags, 'from') ?? packageRoot)
        const source = readSourceFunctions(from, loadFunctionConfig)

        log(ctx, `[sync] 框架自带函数（源：${path.join(from, 'cloudfunctions')}）`)
        for (const item of source) {
            log(ctx, `  ${item.sync.padEnd(9)} ${item.name}${item.sync === 'required' ? '（必选）' : '（可选）'}`)
        }
        emit(ctx, { command: 'sync', ok: true, exitCode: EXIT.OK, data: { source } })

        if (readFlag(flags, 'list')) {
            return EXIT.OK
        }
        throw new CliError(
            '云函数随包分发，无需同步到消费端；如需新增或修改函数，请在框架仓库执行 cbf template scaffold',
            EXIT.USAGE,
            'E_USAGE',
        )
    },
}
