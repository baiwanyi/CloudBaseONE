#!/usr/bin/env node
/**
 * cbf 命令入口：解析子命令、构建上下文、统一错误与退出码。
 * 复用约定：命令表集中在文件底部，新增命令只需注册 summary 与 run；参数解析与输出通道走 lib/。
 * 关键约束：任何失败都必须落到 CliError 的稳定退出码；`--json` 下 stdout 只输出一个结果对象，
 * 诊断信息一律走 stderr。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, readFlag } from './lib/args.mjs'
import { createContext, emit, logError } from './lib/context.mjs'
import { CliError, EXIT } from './lib/errors.mjs'
import { aiCommand } from './commands/ai.mjs'
import { dev, invoke } from './commands/dev.mjs'
import { build, check, deploy, verify } from './commands/pipeline.mjs'
import { pgCommand } from './commands/pg.mjs'
import { env, functionCommand, template } from './commands/resources.mjs'
import { smoke } from './commands/smoke.mjs'
import { sync } from './commands/sync.mjs'
import { types } from './commands/types.mjs'

const HELP = `cbf <命令> [选项]

命令
  dev [--only <fn>] [--port <n>] [-w] 本地多函数网关（按 function.config.ts 的 http 触发转发，-w 热重载）
  invoke <fn> --event <json>   本地调用单个函数（Event 形态调试，event 可写 @文件）
  smoke [--only <fn>]          本地冒烟：进程内调用每个函数，校验状态码、包络与安全响应头
  smoke --device [--base <url>] [--group <g>] 线上冒烟：跑完整设备链路（签发→配对→会话→续期→吊销）
  sync [--list]                列出框架自带云函数（随包分发，无需复制到消费端）
  types                        生成端点契约（types/endpoints.json + endpoints.d.ts）
  build                        准备 .env 并构建全部云函数产物
  verify                       校验产物结构、依赖与可加载性
  check                        规范门禁（目录 / 配置收口 / 包络 / 边界 / 模板）
  deploy                       构建后逐函数部署（需先 tcb login）
  env list                     环境变量清单（只显示是否已填写）
  ai check                      AI 模型可用性预检（需 .env 管理面凭据）
  pg list|check                 PostgreSQL 迁移目录校验（默认 cloudbase/migrations）
  function list                函数清单（add / remove 已停用：源码由框架仓库维护）
  template <子命令>            转发模板注册表（list / show / scaffold / validate）

全局选项
  --json       结构化输出（stdout 只输出一个对象）
  --dry-run    只打印将要执行的动作
  --verbose    输出更详细的日志
  -h, --help   显示帮助
  -v, --version 显示版本

退出码
  0 成功 / 1 未分类失败 / 2 用法错误 / 3 配置缺失 / 4 门禁失败 / 5 构建或自检失败
  6 认证失败 / 7 网络或超时`

/** 读取 CLI 版本号 */
function readVersion() {
    const manifestPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json')
    return JSON.parse(readFileSync(manifestPath, 'utf8')).version
}

/**
 * 命令表：名称即对外命令，run 返回退出码。
 * usage 只用于 `cbf <命令> --help`，与各命令文件里的 summary 就近维护，避免两套帮助文案漂移。
 */
const COMMANDS = {
    dev: { ...dev, usage: 'dev [--only <fn>] [--port <n>] [-w]' },
    invoke: { ...invoke, usage: 'invoke <函数名> --event <json|@文件>' },
    smoke: { ...smoke, usage: 'smoke [--only <fn>] | smoke --device [--base <url>] [--group <g>]' },
    sync: { ...sync, usage: 'sync [--from <dir>] [--list]' },
    types: { ...types, usage: 'types' },
    build: { ...build, usage: 'build [--report] [--update-baseline] [--fail-on-budget]' },
    verify: { ...verify, usage: 'verify [--allow-empty-env-id]' },
    check: { ...check, usage: 'check' },
    deploy: { ...deploy, usage: 'deploy [--only <fn>] [--dry-run]' },
    env: { ...env, usage: 'env list' },
    ai: { ...aiCommand, usage: 'ai check [--provider <name>] [--model <id>]' },
    pg: { ...pgCommand, usage: 'pg <list|check> [--dir <path>]' },
    function: { ...functionCommand, usage: 'function list（add / remove 已停用：源码由框架仓库维护）' },
    template: { ...template, usage: 'template <list|show|scaffold|validate>' },
}

/**
 * 执行一次 CLI 调用。
 * @param {{ positionals: string[], flags: Record<string, string | true> }} parsed 解析后的参数
 * @param {{ json: boolean }} context CLI 上下文
 * @param {string | null} activeCommand 命令名，用于结构化输出
 * @returns {Promise<number>} 退出码
 */
async function main(parsed, context, activeCommand) {
    const { positionals, flags } = parsed
    if (readFlag(flags, 'version') || readFlag(flags, 'v')) {
        const version = readVersion()
        if (context.json) {
            emit(context, { command: activeCommand, ok: true, exitCode: EXIT.OK, data: { version } })
        } else {
            process.stdout.write(`${version}\n`)
        }
        return EXIT.OK
    }
    const name = positionals[0]
    if (name === undefined) {
        if (context.json) {
            emit(context, { command: null, ok: true, exitCode: EXIT.OK, data: { help: HELP } })
        } else {
            process.stdout.write(`${HELP}\n`)
        }
        return EXIT.OK
    }
    const command = COMMANDS[name]
    if (command === undefined) {
        if (readFlag(flags, 'help') || readFlag(flags, 'h')) {
            if (context.json) {
                emit(context, { command: name, ok: true, exitCode: EXIT.OK, data: { help: HELP } })
            } else {
                process.stdout.write(`${HELP}\n`)
            }
            return EXIT.OK
        }
        throw new CliError(`未知命令：${name}（可用 cbf --help 查看）`, EXIT.USAGE, 'E_USAGE')
    }
    // 命令级帮助：只打印用法，不执行命令（避免 cbf build --help 误触发构建）
    if (readFlag(flags, 'help') || readFlag(flags, 'h')) {
        const data = { summary: command.summary, usage: command.usage }
        if (context.json) {
            emit(context, { command: name, ok: true, exitCode: EXIT.OK, data })
        } else {
            process.stdout.write(`cbf ${name} — ${command.summary}\n\n用法：cbf ${command.usage}\n`)
        }
        return EXIT.OK
    }
    return await command.run(context, { positionals: positionals.slice(1), flags })
}

// 只解析一次：错误分支的 emit 与主流程共用同一份 ctx，避免状态漂移
const parsed = parseArgs(process.argv.slice(2))
const context = createContext(parsed.flags)
const activeCommand = parsed.positionals[0] ?? null

try {
    process.exitCode = await main(parsed, context, activeCommand)
} catch (error) {
    const cliError = error instanceof CliError
        ? error
        : new CliError(error instanceof Error ? error.message : String(error), EXIT.FAILURE, 'E_INTERNAL')
    logError(`${cliError.code}: ${cliError.message}`)
    // 失败也只输出一个结果对象：明细由命令通过 CliError.details 携带，避免与命令内的 emit 重复
    emit(context, {
        command: activeCommand,
        ok: false,
        exitCode: cliError.exitCode,
        ...(cliError.details === undefined ? {} : { data: cliError.details }),
        error: { code: cliError.code, message: cliError.message },
    })
    process.exitCode = cliError.exitCode
}
