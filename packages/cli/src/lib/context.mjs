/**
 * CLI 共享上下文：确定消费方项目根、包内资产根、全局开关与输出通道。
 * 复用约定：云函数源码以包内 functionsRoot 为唯一来源；.env、dist/、契约产物等消费方数据以 ctx.root 为基准。
 * 关键约束：项目根默认优先取 cwd 下含工程特征（.env 或 cloudfunctions/）的 cloudbase/ 子目录，
 * 否则用 cwd 本身——仅存在 cloudbase/migrations 等数据目录时不得误判为嵌套工程根；
 * 选定后注入 CBF_ROOT 供子进程与动态加载脚本共享；上下文对象本身只读；
 * `.env` 只由需要它的命令解析一次；`--json` 下 stdout 只允许输出结果对象。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** CLI 包根目录（packages/cli） */
const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/** 框架包根目录：.env.example、cloudfunctions/、cloudbaseone-skill/ 等包内资产的定位基准 */
export const packageRoot = path.resolve(cliRoot, '../..')

/** 云函数源码根：消费端像依赖一样引用，不再复制函数到项目内 */
export const functionsRoot = path.join(packageRoot, 'cloudfunctions')

/**
 * 判断 cwd/cloudbase 是否为旧布局的嵌套工程根。
 * 只有存在工程特征（.env 或 cloudfunctions/）时才切换基准；
 * 官方迁移工具创建的 cloudbase/migrations 只是数据目录，不能把工程根改到该子目录。
 */
function isNestedProjectRoot(cloudbaseRoot) {
    return existsSync(path.join(cloudbaseRoot, '.env')) || existsSync(path.join(cloudbaseRoot, 'cloudfunctions'))
}

/**
 * 创建上下文。
 * @param {Record<string, string | true>} flags 全局开关
 * @returns {{ root: string, json: boolean, dryRun: boolean, verbose: boolean }}
 */
export function createContext(flags) {
    const cwd = process.cwd()
    const cloudbaseRoot = path.join(cwd, 'cloudbase')
    const defaultRoot = isNestedProjectRoot(cloudbaseRoot) ? cloudbaseRoot : cwd
    const root = typeof process.env['CBF_ROOT'] === 'string' && process.env['CBF_ROOT'].length > 0
        ? path.resolve(process.env['CBF_ROOT'])
        : defaultRoot
    process.env['CBF_ROOT'] = root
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
