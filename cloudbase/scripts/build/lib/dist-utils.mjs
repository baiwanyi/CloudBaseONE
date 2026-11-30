/**
 * 产物目录治理：删除、隔离与重建 dist。
 * 复用约定：删除失败的重试与隔离子进程逻辑集中在此，避免主流程散落平台兼容代码。
 * 关键约束：Windows 下大目录可能被索引或杀毒占用，删除失败必须隔离旧产物，
 * 不能与本次新产物混在一起被误部署。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'

/** 历史隔离目录前缀：删除失败的旧 dist 会被改名成该前缀 + 时间戳 */
const STALE_PREFIX = 'dist.stale-'

/**
 * 删除目录：先直接删除，失败则用剥离 NODE_OPTIONS 的子进程重试。
 * 编辑器（如 VSCode 扩展）会通过 NODE_OPTIONS 注入 fs shim，在 Windows 上拦截递归删除大目录，
 * 子进程干净环境可绕过该限制，避免产物迭代时不断产生隔离目录。
 */
export function removeDirectory(directory) {
    try {
        rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
        return true
    } catch {
        const cleanEnv = { ...process.env }
        delete cleanEnv['NODE_OPTIONS']
        const script = `require('node:fs').rmSync(${JSON.stringify(directory)}, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })`
        const result = spawnSync(process.execPath, ['-e', script], { env: cleanEnv, stdio: 'ignore' })
        return result.status === 0 && !existsSync(directory)
    }
}

/** 清理历史隔离目录：删除失败只告警，避免残留无限累积 */
export function cleanStaleDirectories(projectRoot) {
    for (const entry of readdirSync(projectRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith(STALE_PREFIX)) {
            continue
        }
        if (!removeDirectory(path.join(projectRoot, entry.name))) {
            console.warn(`[build] 历史隔离目录 ${entry.name} 仍被占用，跳过清理`)
        }
    }
}

/** 重置产物目录：先清理历史隔离目录，删除失败则改名隔离，最后重建空目录 */
export function resetDistDirectory(projectRoot, distRoot) {
    cleanStaleDirectories(projectRoot)
    if (existsSync(distRoot) && !removeDirectory(distRoot)) {
        const staleDirectory = `${distRoot}.stale-${Date.now()}`
        renameSync(distRoot, staleDirectory)
        console.warn(`[build] 旧产物删除失败（可能被占用），已隔离到 ${path.basename(staleDirectory)}，确认后可手工清理`)
    }
    mkdirSync(distRoot, { recursive: true })
}
