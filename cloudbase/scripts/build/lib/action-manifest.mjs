/**
 * 动作数量快照生成：把 wechat 的动作表规模固化为 packages/wechat-auth/src/action-manifest.ts 的单个常量。
 * 复用约定：其它函数需要动作数量时读快照，而不是 import wechat 模块，避免跨函数依赖。
 * 关键约束：只导出数量，不扩散动作名、上游路径与规则细节；快照随每次构建重写，
 * 因此不会与源表漂移；临时 bundle 无论成功失败都要清理。
 */
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

/**
 * 生成动作数量快照；动作表不存在时直接跳过（例如裁剪后的最小部署）。
 * @param {{ functionsRoot: string, projectRoot: string, rootRequire: NodeRequire }} input
 */
export async function generateActionManifest({ functionsRoot, projectRoot, rootRequire, log = console.log }) {
    const actionsEntry = path.join(functionsRoot, 'wechat', 'lib', 'actionRegistry.ts')
    if (!existsSync(actionsEntry)) {
        console.warn('[build] 未找到 wechat/lib/actionRegistry.ts，跳过动作数量快照；packages/wechat-auth/src/action-manifest.ts 若存在将保留旧值')
        return
    }
    const tempBundle = path.join(tmpdir(), `zhai-actions-${String(process.pid)}.cjs`)
    let count
    try {
        await build({
            entryPoints: [actionsEntry],
            outfile: tempBundle,
            bundle: true,
            platform: 'node',
            target: 'node24',
            format: 'cjs',
            logLevel: 'silent',
        })
        const { ACTIONS } = rootRequire(tempBundle)
        count = Object.keys(ACTIONS).length
    } finally {
        // 构建或加载失败也要清理临时产物，避免 %TEMP% 反复累积
        rmSync(tempBundle, { force: true })
    }
    const content = `/**
 * 动作数量快照（自动生成，勿手改）：由 scripts/build/build-functions.mjs 从 wechat/lib/actionRegistry.ts 生成。
 * 复用约定：其它云函数需要动作数量时读本文件，不直接 import wechat 模块。
 * 关键约束：只含数量，不含动作名、上游路径与规则细节；改动作表后重新构建即同步。
 */

/** 已登记动作总数 */
export const ACTION_COUNT = ${count}
`
    writeFileSync(path.join(projectRoot, 'packages', 'wechat-auth', 'src', 'action-manifest.ts'), content)
    log(`[build] 已生成动作数量快照：${count} 个动作`)
}
