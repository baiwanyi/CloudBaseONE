/**
 * 资源管理命令：env / function / template，覆盖环境变量清单、函数脚手架与模板注册表。
 * 复用约定：读取类命令只输出元信息（键名、是否填写、文件是否存在），绝不回显配置取值；
 * 生成与删除尽量复用 scripts/template 的实现，避免两套脚手架逻辑。
 * 关键约束：删除操作必须显式 `--yes`，且 `--dry-run` 下只打印不执行；
 * `.env` 只解析一次，字段名规范之外的键不被采纳。
 */
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { readFlag, readValue } from '../lib/args.mjs'
import { emit, log } from '../lib/context.mjs'
import { CliError, EXIT } from '../lib/errors.mjs'
import { runScript } from '../lib/exec.mjs'

/**
 * 读取 .env 的键名与是否有值。
 * @param {string} root 项目根
 * @returns {Array<{ name: string, hasValue: boolean }>}
 */
function readEnvEntries(root) {
    const envPath = path.join(root, '.env')
    if (!existsSync(envPath)) {
        throw new CliError('.env 不存在：请从 .env.example 复制或先执行 cbf build', EXIT.CONFIG, 'E_CONFIG')
    }
    const entries = []
    for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/u)) {
        const matched = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/u.exec(line)
        if (matched === null) {
            continue
        }
        const name = matched[1] ?? ''
        const rawValue = matched[2] ?? ''
        entries.push({ name, hasValue: rawValue.trim() !== '' })
    }
    return entries
}

/** 扫描函数目录，只收集结构性信息 */
function listFunctions(root) {
    const functionsRoot = path.join(root, 'cloudfunctions')
    if (!existsSync(functionsRoot)) {
        throw new CliError('cloudfunctions/ 目录不存在', EXIT.CONFIG, 'E_CONFIG')
    }
    return readdirSync(functionsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
        .map((entry) => {
            const directory = path.join(functionsRoot, entry.name)
            return {
                name: entry.name,
                hasEntry: existsSync(path.join(directory, 'index.ts')),
                hasWebEntry: existsSync(path.join(directory, 'server.ts')),
                hasBootstrap: existsSync(path.join(directory, 'scf_bootstrap')),
                hasReadme: existsSync(path.join(directory, 'README.md')),
            }
        })
        .sort((left, right) => left.name.localeCompare(right.name))
}

/** 环境变量清单 */
export const env = {
    summary: '查看环境变量清单（只显示是否已填写）',
    run(ctx, { positionals }) {
        const action = positionals[0] ?? 'list'
        if (action !== 'list') {
            throw new CliError(`不支持的 env 子命令：${action}（当前仅支持 list）`, EXIT.USAGE, 'E_USAGE')
        }
        const entries = readEnvEntries(ctx.root)
        emit(ctx, { command: 'env list', ok: true, exitCode: EXIT.OK, data: entries })
        log(ctx, '变量名                          已填写')
        for (const entry of entries) {
            log(ctx, `${entry.name.padEnd(32)} ${entry.hasValue ? '是' : '否'}`)
        }
        return EXIT.OK
    },
}

/** 函数脚手架与清单 */
export const functionCommand = {
    summary: '函数清单与脚手架：list / add / remove',
    run(ctx, { positionals, flags }) {
        const action = positionals[0]
        const name = positionals[1] ?? null

        if (action === 'list') {
            const functions = listFunctions(ctx.root)
            emit(ctx, { command: 'function list', ok: true, exitCode: EXIT.OK, data: functions })
            log(ctx, '函数      入口   Web 入口  启动脚本  README')
            for (const item of functions) {
                log(ctx, [
                    item.name.padEnd(10),
                    item.hasEntry ? '是' : '否',
                    item.hasWebEntry ? '是' : '否',
                    item.hasBootstrap ? '是' : '否',
                    item.hasReadme ? '是' : '否',
                ].join('       '))
            }
            return EXIT.OK
        }

        if (action === 'add') {
            if (name === null) {
                throw new CliError('用法：cbf function add <name> [--template <id>]', EXIT.USAGE, 'E_USAGE')
            }
            const templateId = readValue(flags, 'template')
            const argv = ['scaffold', name]
            if (templateId !== null) {
                argv.push('--template', templateId)
            }
            const result = runScript(ctx, 'scripts/template/template.mjs', argv)
            if (result.status !== EXIT.OK) {
                throw new CliError('函数生成失败：请查看上方输出', EXIT.FAILURE, 'E_EXEC')
            }
            return EXIT.OK
        }

        if (action === 'remove') {
            if (name === null) {
                throw new CliError('用法：cbf function remove <name> --yes', EXIT.USAGE, 'E_USAGE')
            }
            if (!readFlag(flags, 'yes')) {
                throw new CliError('删除函数需显式加 --yes', EXIT.USAGE, 'E_USAGE')
            }
            const directory = path.join(ctx.root, 'cloudfunctions', name)
            if (!existsSync(directory)) {
                throw new CliError(`函数不存在：${name}`, EXIT.USAGE, 'E_USAGE')
            }
            if (ctx.dryRun) {
                log(ctx, `[dry-run] 将删除 cloudfunctions/${name}`)
                return EXIT.OK
            }
            rmSync(directory, { recursive: true, force: true })
            log(ctx, `已删除 cloudfunctions/${name}`)
            return EXIT.OK
        }

        throw new CliError('用法：cbf function <list|add|remove> ...', EXIT.USAGE, 'E_USAGE')
    },
}

/** 模板注册表：全部转发给 scripts/template */
export const template = {
    summary: '模板注册表：list / show / scaffold / validate',
    run(ctx, { positionals }) {
        if (positionals.length === 0) {
            throw new CliError('用法：cbf template <list|show|scaffold|validate>', EXIT.USAGE, 'E_USAGE')
        }
        const result = runScript(ctx, 'scripts/template/template.mjs', positionals)
        if (result.status !== EXIT.OK) {
            throw new CliError('模板命令失败：请查看上方输出', EXIT.FAILURE, 'E_EXEC')
        }
        return EXIT.OK
    },
}
