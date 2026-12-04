/**
 * 函数清单：按目录约定（忽略下划线/点开头）枚举参与构建与调试的函数名。
 * 复用约定：`dev` 与 `smoke` 共用同一份判断，避免「哪些目录算函数」在两处漂移。
 * 关键约束：只按目录与 `index.ts` 存在性判定，不解析配置（配置校验由 function-config 负责）。
 */
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { CliError, EXIT } from './errors.mjs'

/**
 * 列出函数名。
 * @param {string} root 项目根
 * @param {string | null} only 只保留指定函数
 * @returns {string[]} 按名称排序的函数名
 */
export function listFunctionNames(root, only = null) {
    const functionsRoot = path.join(root, 'cloudfunctions')
    if (!existsSync(functionsRoot)) {
        throw new CliError(`云函数目录不存在：${functionsRoot}`, EXIT.CONFIG, 'E_CONFIG')
    }
    return readdirSync(functionsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
        .filter((entry) => existsSync(path.join(functionsRoot, entry.name, 'index.ts')))
        .map((entry) => entry.name)
        .filter((name) => only === null || name === only)
        .sort()
}
