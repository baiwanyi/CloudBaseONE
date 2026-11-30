/**
 * CloudBase 云函数统一构建脚本：遍历 cloudfunctions/* 下含 index.ts 的函数，
 * 用 esbuild 产出 Node 24 CJS 单文件，并按「自包含」模式生成独立部署目录。
 *
 * 布局：dist/<fn>/index.js + package.json + cloudbaserc.json + node_modules/（仅外部依赖函数）。
 * 产物按生产标准压缩（esbuild minify + keepNames），并现场计算 gzip 体积用于评估（不落盘）。
 * 依赖策略：Node 22+ 运行时不再支持云端安装依赖（CLI 3.9 帮助明示 installDependency 会被忽略），
 * 因此构建期必须把生产依赖 dereference 后打进包内，并把 installDependency 固定为 false。
 *
 * 复用约定：依赖闭包、目录治理、env 解析与动作快照分别落在 scripts/build/lib/ 下，
 * 本文件只保留「扫描函数 → 构建 → 写配置」主流程，便于单测与复用。
 * 关键约束：SDK 因 createRequire(import.meta.url) 无法内联，保持 external，由依赖闭包补依赖树；
 * envVariables 出现未展开的 {{env.*}} 模板即判定构建失败；同名依赖解析到不同真实路径直接失败；
 * 根配置不写 envVariables，避免模板字面量上云或真实密钥进版本库。
 */
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { generateActionManifest } from './lib/action-manifest.mjs'
import { collectDependencyClosure, materializeDependencies, measureGzip } from './lib/dependencies.mjs'
import { resetDistDirectory } from './lib/dist-utils.mjs'
import {
    buildFunctionEnvVariables,
    buildRootConfig,
    createEnvExpander,
    loadEnvFile,
} from './lib/env-config.mjs'

const scriptsDir = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(scriptsDir, '../..')
const functionsRoot = path.join(projectRoot, 'cloudfunctions')
const distRoot = path.join(projectRoot, 'dist')
const configPath = path.join(projectRoot, 'cloudbaserc.json')

/** 若依赖本机 require，根 package.json 作为解析基点 */
const rootRequire = createRequire(path.join(projectRoot, 'package.json'))

/** 不打进 bundle、由 node_modules 承载的运行时依赖：与下方 esbuild external 保持一致 */
const externalPackages = ['@cloudbase/js-sdk']

/** 所有函数共用的运行参数 */
const functionDefaults = {
    timeout: 60,
    // cbf（function_v2）底座仅支持 1024 / 2048 / 3072；GitHub 官方 toolkit 文档确认默认 1024
    memorySize: 1024,
    runtime: 'Nodejs24.11',
    // Node 22+ 不支持云端安装依赖，依赖随包上传，此开关必须为 false
    installDependency: false,
    // 只排除 sourcemap：node_modules 必须随包上传，不能再被 ignore 掉
    ignore: ['*.map'],
    envVariables: {
        // Web 函数是长驻进程，SDK 无法从事件上下文推断地域，必须显式注入
        TENCENTCLOUD_REGION: '{{env.TENCENTCLOUD_REGION}}',
        CLOUDBASE_ENV_ID: '{{env.CLOUDBASE_ENV_ID}}',
        CLOUDBASE_APIKEY: '{{env.CLOUDBASE_APIKEY}}',
        CLOUDBASE_MASTER_KEY: '{{env.CLOUDBASE_MASTER_KEY}}',
        CLOUDBASE_MASTER_KEY_NEXT: '{{env.CLOUDBASE_MASTER_KEY_NEXT}}',
        CLOUDBASE_SIGNATURE_WINDOW: '{{env.CLOUDBASE_SIGNATURE_WINDOW}}',
        CLOUDBASE_TIMEOUT_MS: '{{env.CLOUDBASE_TIMEOUT_MS}}',
        WECHAT_UPLOAD_TIMEOUT_MS: '{{env.WECHAT_UPLOAD_TIMEOUT_MS}}',
        CLOUDBASE_MAX_BODY_BYTES: '{{env.CLOUDBASE_MAX_BODY_BYTES}}',
        WECHAT_MAX_MEDIA_BYTES: '{{env.WECHAT_MAX_MEDIA_BYTES}}',
        WECHAT_TOKEN_EARLY_REFRESH_SECONDS: '{{env.WECHAT_TOKEN_EARLY_REFRESH_SECONDS}}',
        WECHAT_TOKEN_MODE: '{{env.WECHAT_TOKEN_MODE}}',
        CLOUDBASE_REFRESH_LOCK_TIMEOUT_MS: '{{env.CLOUDBASE_REFRESH_LOCK_TIMEOUT_MS}}',
        CLOUDBASE_LOG_RETENTION_DAYS: '{{env.CLOUDBASE_LOG_RETENTION_DAYS}}',
        CLOUDBASE_MAX_ATTEMPTS: '{{env.CLOUDBASE_MAX_ATTEMPTS}}',
        WECHAT_API_ORIGIN: '{{env.WECHAT_API_ORIGIN}}',
        CLOUDBASE_CORS_ORIGINS: '{{env.CLOUDBASE_CORS_ORIGINS}}',
        CLOUDBASE_CLIENT_IP_FIELD: '{{env.CLOUDBASE_CLIENT_IP_FIELD}}',
    },
}

/**
 * 各函数实际读取的环境变量白名单：health 只经 shared/config-probe 读主密钥与签名窗口，
 * 其余微信业务参数对它无意义；按函数裁剪，避免无关配置扩散到不需要的函数。
 * 未列出的函数注入全部变量。
 */
const functionEnvAllowList = {
    health: ['CLOUDBASE_MASTER_KEY', 'CLOUDBASE_MASTER_KEY_NEXT', 'CLOUDBASE_SIGNATURE_WINDOW'],
}

const functionDirs = readdirSync(functionsRoot, { withFileTypes: true })
    // 约定：下划线或点开头的目录是模板/草稿，只参与类型检查，不参与构建与部署
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
    .map((entry) => path.join(functionsRoot, entry.name))
    .filter((dir) => existsSync(path.join(dir, 'index.ts')))

if (functionDirs.length === 0) {
    throw new Error('cloudfunctions/ 下未找到含 index.ts 的函数目录')
}

const functionNames = functionDirs.map((dir) => path.basename(dir))

// 读取 .env 展开 cloudbaserc 模板：部署脚本在 dist/<fn>/ 子目录执行，CLI 不读父目录 .env，
// 必须在构建时把 {{env.*}} 替换成实际值，否则云端函数拿不到主密钥等配置。
const envValues = loadEnvFile(path.join(projectRoot, '.env'))
const expandEnv = createEnvExpander(envValues)

// 最小 manifest：devDependencies 不上传，生产依赖随包内 node_modules 提供
const projectManifest = JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
const runtimeDependencies = projectManifest.dependencies ?? {}
const manifestTextOf = (name) => `${JSON.stringify({ name, private: true, dependencies: runtimeDependencies }, null, 4)}\n`
const manifestHash = createHash('sha256').update(manifestTextOf('runtime')).digest('hex').slice(0, 8)

const expandedEnvId = expandEnv('{{env.CLOUDBASE_ENV_ID}}')
if (expandedEnvId === '' || expandedEnvId.startsWith('{{')) {
    console.warn('[build] 警告：CLOUDBASE_ENV_ID 未配置，产物可用于本地自检，但部署前自检会拒绝该产物')
}

resetDistDirectory(projectRoot, distRoot)
await generateActionManifest({ functionsRoot, projectRoot, rootRequire })

for (const functionName of functionNames) {
    const deployDir = path.join(distRoot, functionName)
    mkdirSync(deployDir, { recursive: true })
    const bundlePath = path.join(deployDir, 'index.js')

    await build({
        absWorkingDir: path.join(functionsRoot, functionName),
        entryPoints: ['index.ts'],
        outfile: bundlePath,
        bundle: true,
        platform: 'node',
        target: 'node24',
        format: 'cjs',
        sourcemap: false,
        // 生产包压缩：keepNames 保留函数与类名，云端堆栈与日志仍可定位到具体实现
        minify: true,
        keepNames: true,
        legalComments: 'none',
        external: externalPackages,
        banner: { js: `/* runtime-manifest:${manifestHash} */\n` },
        logLevel: 'info',
    })
    const indexGzip = measureGzip(bundlePath)

    // Web 函数形态（可选）：存在 server.ts 时额外产出 HTTP 直连入口，并强制要求 scf_bootstrap
    const serverEntry = path.join(functionsRoot, functionName, 'server.ts')
    const serverBundlePath = path.join(deployDir, 'server.js')
    let serverGzip = null
    if (existsSync(serverEntry)) {
        await build({
            absWorkingDir: path.join(functionsRoot, functionName),
            entryPoints: ['server.ts'],
            outfile: serverBundlePath,
            bundle: true,
            platform: 'node',
            target: 'node24',
            format: 'cjs',
            sourcemap: false,
            // Web 入口同样压缩，keepNames 保留函数与类名
            minify: true,
            keepNames: true,
            legalComments: 'none',
            external: externalPackages,
            banner: { js: `/* runtime-manifest:${manifestHash} */\n` },
            logLevel: 'info',
        })
        const bootstrapPath = path.join(functionsRoot, functionName, 'scf_bootstrap')
        if (!existsSync(bootstrapPath)) {
            throw new Error(`[build] ${functionName}/ 存在 server.ts 但缺少 scf_bootstrap，Web 函数无法启动`)
        }
        cpSync(bootstrapPath, path.join(deployDir, 'scf_bootstrap'))
        serverGzip = measureGzip(serverBundlePath)
    }

    // 依赖随包上传：只注入产物里真正 require 到的外部包，health 这类无外部依赖的函数保持轻量
    const bundleText = [bundlePath, serverBundlePath]
        .filter((file) => existsSync(file))
        .map((file) => readFileSync(file, 'utf8'))
        .join('\n')
    const requiredExternals = externalPackages.filter((pkg) => bundleText.includes(`require("${pkg}")`))
    let dependencySummary = '无外部依赖'
    if (requiredExternals.length > 0) {
        const { resolved, skipped } = collectDependencyClosure(requiredExternals, rootRequire)
        const { bytes, count } = materializeDependencies(resolved, path.join(deployDir, 'node_modules'))
        dependencySummary = `${count} 个包 / ${(bytes / 1024 / 1024).toFixed(2)} MiB`
        if (skipped.length > 0) {
            console.warn(`[build] ${functionName}/ 跳过无法解析的依赖：${skipped.join('、')}（若为运行时必需，隔离加载探针会失败）`)
        }
    }

    // 配置展开必须完整：残留模板会把字面量写进云端环境变量，导致函数启动即配置非法
    const { values: expandedEnvVariables, unresolvedKeys } = buildFunctionEnvVariables(
        functionDefaults.envVariables,
        functionEnvAllowList[functionName],
        expandEnv,
    )
    if (unresolvedKeys.length > 0) {
        throw new Error(
            `[build] ${functionName}/ 存在未展开的环境变量模板：${unresolvedKeys.join('、')}；请在 .env 中补齐后重试`,
        )
    }

    writeFileSync(path.join(deployDir, 'package.json'), manifestTextOf(`${functionName}-deploy`))
    writeFileSync(
        path.join(deployDir, 'cloudbaserc.json'),
        `${JSON.stringify({
            envId: expandedEnvId,
            functionRoot: '.',
            functions: [{
                name: functionName,
                handler: 'index.main',
                ...functionDefaults,
                envVariables: expandedEnvVariables,
            }],
        }, null, 4)}\n`,
    )
    const gzipSummary = serverGzip === null
        ? `gzip ${(indexGzip.gzBytes / 1024).toFixed(1)} KiB`
        : `gzip index ${(indexGzip.gzBytes / 1024).toFixed(1)} KiB / server ${(serverGzip.gzBytes / 1024).toFixed(1)} KiB`
    console.log(
        `[build] ${functionName}/ 完成（index.js ${(indexGzip.rawBytes / 1024).toFixed(1)} KiB，${gzipSummary}，依赖 ${dependencySummary}，manifest ${manifestHash}）`,
    )
}

// 根目录 cloudbaserc.json：仅声明函数清单（供声明式部署与工具读取）。
// Web 函数的访问路径由首次部署的 `--httpFn --path` 自动创建，这里不再重复声明路由：
// 两套机制并存会把已建好的 WEB_SCF 路由改写成 SCF 并关闭路径透传，导致函数只能收到空事件。
// 根配置不承载 envVariables：展开值会把真实主密钥带进版本库，模板又会被声明式部署当作字面量，
// 环境变量统一由 dist/<函数名>/cloudbaserc.json（构建期展开、不入版本库）提供。
const config = buildRootConfig({ envId: expandedEnvId, functionNames, functionDefaults })
writeFileSync(configPath, `${JSON.stringify(config, null, 4)}\n`, 'utf8')
console.log(`[build] cloudbaserc.json 已生成，包含 ${functionNames.length} 个函数`)
