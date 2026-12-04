/**
 * 函数清单：按目录约定（忽略下划线/点开头）枚举参与构建与调试的函数。
 * 复用约定：`dev`、`smoke` 与 `function list` 共用同一份目录枚举，避免「哪些目录算函数」在多处漂移。
 * 关键约束：只按目录与 `index.ts` 存在性判定，不解析配置（配置校验由 function-config 负责）。
 */
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { CliError, EXIT } from './errors.mjs'

/**
 * 列出函数目录：忽略下划线与点开头项，按名称排序。
 * @param {string} root 项目根
 * @returns {Array<{ name: string, dir: string }>} 目录名与绝对路径
 */
export function listFunctionDirectories(root) {
    const functionsRoot = path.join(root, 'cloudfunctions')
    if (!existsSync(functionsRoot)) {
        throw new CliError(`云函数目录不存在：${functionsRoot}`, EXIT.CONFIG, 'E_CONFIG')
    }
    return readdirSync(functionsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort()
        .map((name) => ({ name, dir: path.join(functionsRoot, name) }))
}

/**
 * 列出函数名。
 * @param {string} root 项目根
 * @param {string | null} only 只保留指定函数
 * @returns {string[]} 按名称排序的函数名
 */
export function listFunctionNames(root, only = null) {
    return listFunctionDirectories(root)
        .filter(({ dir }) => existsSync(path.join(dir, 'index.ts')))
        .map(({ name }) => name)
        .filter((name) => only === null || name === only)
}
