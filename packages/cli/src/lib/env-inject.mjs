/**
 * 项目环境注入：把 `.env` 读入 `process.env`，供本地 dev / invoke 使用。
 * 复用约定：与构建期同一份 `loadEnvFile` 解析，保证本地与云端读到同样的键值；
 * 已存在的环境变量优先，不覆盖调用方显式设置。
 * 关键约束：只注入不打印取值；返回注入键数用于启动日志。
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { packageRoot } from './context.mjs'

/** 禁止从 .env 注入的运行时变量：会改变 Node 启动行为或进程根目录 */
const BLOCKED_ENV_KEYS = new Set(['NODE_OPTIONS', 'NODE_PATH', 'PATH', 'CBF_ROOT'])

/**
 * 注入项目 `.env`。
 * @param {{ root: string }} ctx CLI 上下文
 * @returns {Promise<number>} 注入的键数量
 */
export async function injectProjectEnv(ctx) {
    const envConfigUrl = pathToFileURL(path.join(packageRoot, 'scripts', 'build', 'lib', 'env-config.mjs')).href
    const { loadEnvFile } = await import(envConfigUrl)
    const values = loadEnvFile(path.join(ctx.root, '.env'))
    let count = 0
    for (const [key, value] of Object.entries(values)) {
        if (BLOCKED_ENV_KEYS.has(key)) continue
        if (process.env[key] === undefined) {
            process.env[key] = value
            count += 1
        }
    }
    return count
}
