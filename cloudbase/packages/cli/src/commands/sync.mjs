/**
 * 默认函数同步：把框架自带的云函数按 `sync` 策略复制到目标项目。
 * 复用约定：函数清单与配置解析复用 lib/functions 与 function-config，与 build / dev 同一套口径；
 * 复制时跳过 `node_modules` 与 `.git`，依赖统一由目标项目根安装。
 * 关键约束：`required` 函数始终同步（如 health），`optional` 必须显式列在 `--functions` 中；
 * 目标已存在同名函数时默认跳过，需 `--force` 才覆盖——避免误删消费方改动。
 */
import { cpSync, existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFlag, readValue } from '../lib/args.mjs'
import { emit, log } from '../lib/context.mjs'
import { CliError, EXIT } from '../lib/errors.mjs'
import { listFunctionNames } from '../lib/functions.mjs'

/**
 * 读取源目录的函数与同步策略。
 * @param {string} from 框架根目录
 * @param {(dir: string, name: string) => Record<string, unknown>} loadConfig 配置加载器
 */
function readSourceFunctions(from, loadConfig) {
    const names = listFunctionNames(from)
    if (names.length === 0) {
        throw new CliError(`源目录下没有可同步的函数：${path.join(from, 'cloudfunctions')}`, EXIT.CONFIG, 'E_CONFIG')
    }
    return names.map((name) => {
        const config = loadConfig(path.join(from, 'cloudfunctions', name), name)
        return { name, sync: config.sync === 'required' ? 'required' : 'optional' }
    })
}

/** 同步框架默认云函数 */
export const sync = {
    summary: '同步框架默认云函数（required 必选，optional 按需）',
    async run(ctx, { flags }) {
        const { loadFunctionConfig } = await import(
            pathToFileURL(path.join(ctx.root, 'scripts', 'build', 'lib', 'function-config.mjs')).href
        )
        const from = path.resolve(ctx.root, readValue(flags, 'from') ?? '.')
        const to = path.resolve(ctx.root, readValue(flags, 'to') ?? '.')
        const force = readFlag(flags, 'force')
        const picked = (readValue(flags, 'functions') ?? '')
            .split(',')
            .map((item) => item.trim())
            .filter((item) => item.length > 0)

        const source = readSourceFunctions(from, loadFunctionConfig)

        // --list：只输出清单与策略，便于消费方决定要哪些
        if (readFlag(flags, 'list')) {
            log(ctx, `[sync] 框架默认函数（源：${path.join(from, 'cloudfunctions')}）`)
            for (const item of source) {
                log(ctx, `  ${item.sync.padEnd(9)} ${item.name}${item.sync === 'required' ? '（必选）' : '（可选）'}`)
            }
            emit(ctx, { command: 'sync', ok: true, exitCode: EXIT.OK, data: { source } })
            return EXIT.OK
        }

        const unknown = picked.filter((name) => !source.some((item) => item.name === name))
        if (unknown.length > 0) {
            throw new CliError(
                `--functions 含未知函数：${unknown.join('、')}（可用 --list 查看）`,
                EXIT.USAGE,
                'E_USAGE',
            )
        }

        const targetRoot = path.join(to, 'cloudfunctions')
        mkdirSync(targetRoot, { recursive: true })

        const results = []
        for (const item of source) {
            const selected = item.sync === 'required' || picked.includes(item.name)
            if (!selected) {
                results.push({ name: item.name, sync: item.sync, status: 'skipped' })
                continue
            }
            const targetDir = path.join(targetRoot, item.name)
            if (existsSync(targetDir) && !force) {
                results.push({ name: item.name, sync: item.sync, status: 'exists' })
                continue
            }
            cpSync(path.join(from, 'cloudfunctions', item.name), targetDir, {
                recursive: true,
                force: true,
                filter: (sourcePath) => {
                    const base = path.basename(sourcePath)
                    return base !== 'node_modules' && base !== '.git' && base !== 'dist'
                },
            })
            results.push({ name: item.name, sync: item.sync, status: 'copied' })
        }

        for (const item of results) {
            const mark = item.status === 'copied' ? '✔' : item.status === 'exists' ? '!' : '-'
            const note = item.status === 'copied'
                ? '已同步'
                : item.status === 'exists'
                    ? '目标已存在，跳过（加 --force 覆盖）'
                    : '未选中'
            log(ctx, `  ${mark} ${item.name.padEnd(12)} ${item.sync.padEnd(9)} ${note}`)
        }

        const copied = results.filter((item) => item.status === 'copied').length
        if (copied === 0 && results.every((item) => item.status !== 'exists')) {
            throw new CliError('没有可同步的函数：请用 --functions 指定 optional 函数', EXIT.USAGE, 'E_USAGE')
        }
        emit(ctx, {
            command: 'sync',
            ok: true,
            exitCode: EXIT.OK,
            data: { from, to, functions: results },
        })
        log(ctx, `[sync] 已同步 ${String(copied)} 个函数到 ${targetRoot}`)
        return EXIT.OK
    },
}
