/**
 * 函数契约收集：扫描 cloudfunctions/ 并归一出对外契约（端点、形态、运行参数、环境变量）。
 * 复用约定：`cbf types`（生成）与 `cbf check`（校验）共用本模块，保证两边同一口径；
 * 只读配置，不解析业务源码，避免契约与实现耦合。
 * 关键约束：按函数名排序、字段顺序固定，保证输出幂等（可用于 CI 漂移检测）。
 */
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { loadFunctionConfig } from './function-config.mjs'

/**
 * 收集全部函数的对外契约。
 * @param {string} root 项目根目录（含 cloudfunctions/ 与 packages/）
 * @returns {Array<{ name: string, kind: 'http' | 'event', route: string | null, timeout: number, memorySize: number, runtime: string, envKeys: string[], optionalEnvKeys: string[] }>}
 */
export function collectFunctionContracts(root) {
    const functionsRoot = path.join(root, 'cloudfunctions')
    const names = readdirSync(functionsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort()
    return names.map((name) => {
        const config = loadFunctionConfig(path.join(functionsRoot, name), name)
        return {
            name: config.name,
            kind: config.isWeb ? 'http' : 'event',
            sync: config.sync,
            route: config.routePath,
            timeout: config.timeout,
            memorySize: config.memorySize,
            runtime: config.runtime,
            envKeys: [...config.envKeys],
            optionalEnvKeys: [...config.optionalEnvKeys],
        }
    })
}
