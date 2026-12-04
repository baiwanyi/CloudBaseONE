/**
 * 本地模块加载：把 TS 入口用 esbuild 打成临时 CJS 后 require，供 dev / invoke 使用。
 * 复用约定：本地调试与构建使用同一套 esbuild 参数（platform/target/format/external），
 * 避免「本地能跑、云端打包后行为不同」。
 * 关键约束：产物写入 `.cbf/dev/`（已 gitignore），每次加载前清 require 缓存以支持重复调用；
 * `@cloudbase/js-sdk` 保持 external——其内部使用 createRequire，内联会导致运行时解析失败。
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { build } from 'esbuild'
import { packageRoot } from './context.mjs'

/** 本地加载不内联、由框架包 node_modules 提供的运行时依赖 */
const EXTERNAL_PACKAGES = ['@cloudbase/js-sdk']

/**
 * 打包并加载一个 TS 入口。
 * @param {{ root: string }} ctx CLI 上下文
 * @param {{ entry: string, outfile: string, externals?: readonly string[] }} options 入口、输出位置与外部依赖
 * @returns {Promise<Record<string, unknown>>} 入口模块导出
 */
export async function loadTsModule(ctx, { entry, outfile, externals = [] }) {
    // 产物必须落在项目根内，防止函数名越界时把临时包写到外部
    const relativeOut = path.relative(ctx.root, outfile)
    if (relativeOut === '..' || relativeOut.startsWith(`..${path.sep}`) || path.isAbsolute(relativeOut)) {
        throw new Error(`打包产物超出项目根：${outfile}`)
    }
    // 唯一临时产物：含 pid 与随机串，避免并发进程或热重载互相覆盖
    const parsed = path.parse(outfile)
    const uniqueOut = path.join(
        parsed.dir,
        `${parsed.name}.${process.pid}.${randomUUID().replace(/-/gu, '')}${parsed.ext}`,
    )
    mkdirSync(path.dirname(uniqueOut), { recursive: true })
    await build({
        entryPoints: [entry],
        outfile: uniqueOut,
        bundle: true,
        platform: 'node',
        target: 'node24',
        format: 'cjs',
        sourcemap: false,
        logLevel: 'silent',
        external: [...externals],
    })
    const projectRequire = createRequire(path.join(packageRoot, 'package.json'))
    const resolved = projectRequire.resolve(uniqueOut)
    delete projectRequire.cache[resolved]
    try {
        return projectRequire(resolved)
    } finally {
        delete projectRequire.cache[resolved]
        unlinkSync(uniqueOut)
    }
}

/**
 * 加载云函数入口：保持 SDK external，与线上构建口径一致。
 * @param {{ root: string }} ctx CLI 上下文
 * @param {{ functionDir: string, name: string, outDir: string }} options 函数目录、名称与临时输出目录
 */
export async function loadFunctionMain(ctx, { functionDir, name, outDir }) {
    return loadTsModule(ctx, {
        entry: path.join(functionDir, 'index.ts'),
        outfile: path.join(outDir, `${name}.cjs`),
        externals: EXTERNAL_PACKAGES,
    })
}

/**
 * 加载运行时 HTTP 适配层（本地网关复用平台的 event 归一与响应写回）。
 * @param {{ root: string }} ctx CLI 上下文
 * @param {string} outDir 临时输出目录
 */
export async function loadRuntimeServer(ctx, outDir) {
    return loadTsModule(ctx, {
        entry: path.join(packageRoot, 'packages', 'runtime', 'src', 'middleware', 'http', 'server.ts'),
        outfile: path.join(outDir, 'runtime-server.cjs'),
    })
}
