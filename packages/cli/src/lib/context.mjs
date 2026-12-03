/**
 * CLI 共享上下文：确定项目根、全局开关与输出通道，供所有命令复用。
 * 复用约定：命令通过 context 访问根目录与输出能力，不各自读取 process.argv 或拼接路径。
 * 关键约束：上下文只读；`.env` 只由需要它的命令解析一次；`--json` 下 stdout 只允许输出结果对象。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** CLI 包根目录（packages/cli） */
const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/**
 * 创建上下文。
 * @param {Record<string, string | true>} flags 全局开关
 * @returns {{ root: string, json: boolean, dryRun: boolean, verbose: boolean }}
 */
export function createContext(flags) {
    const root = typeof process.env['CBF_ROOT'] === 'string' && process.env['CBF_ROOT'].length > 0
        ? path.resolve(process.env['CBF_ROOT'])
        : path.resolve(cliRoot, '../..')
    return {
        root,
        json: flags['json'] === true || flags['json'] === 'true',
        dryRun: flags['dry-run'] === true || flags['dry-run'] === 'true',
        verbose: flags['verbose'] === true || flags['verbose'] === 'true',
    }
}

/**
 * 输出人类可读信息（仅非 JSON 模式）。
 * @param {{ json: boolean }} ctx
 * @param {string} message
 */
export function log(ctx, message) {
    if (!ctx.json) {
        process.stdout.write(`${message}\n`)
    }
}

/**
 * 输出诊断信息（始终写 stderr）。
 * @param {string} message
 */
export function logError(message) {
    process.stderr.write(`${message}\n`)
}

/**
 * 输出结构化结果（仅 JSON 模式）。
 * @param {{ json: boolean }} ctx
 * @param {unknown} payload
 */
export function emit(ctx, payload) {
    if (ctx.json) {
        process.stdout.write(`${JSON.stringify(payload)}\n`)
    }
}
