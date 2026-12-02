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
 * 配置出现未展开的 {{env.*}} 模板即判定构建失败；同名依赖解析到不同真实路径直接失败；
 * 配置一律以 process.env 赋值注入产物 banner，cloudbaserc.json 不带 envVariables
 * （CLI 3.9.5 经该字段部署会触发平台保留环境变量校验），真实密钥只在 .env 与产物中，不进版本库。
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
    findMissingRequiredKeys,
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

/** 需经 gateway.routes 声明式建路由的函数：当前全部为 Web 函数，首次部署的 --httpFn 已自动建路由，故为空 */
const SCF_ROUTE_BINDINGS = {}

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
        // 只注入必须显式提供的参数；其它可选参数由代码默认值生效。
        CLOUDBASE_REGION: '{{env.CLOUDBASE_REGION}}',
        CLOUDBASE_ENV_ID: '{{env.CLOUDBASE_ENV_ID}}',
        CLOUDBASE_APIKEY: '{{env.CLOUDBASE_APIKEY}}',
        CLOUDBASE_MASTER_KEY: '{{env.CLOUDBASE_MASTER_KEY}}',
        CLOUDBASE_MASTER_KEY_NEXT: '{{env.CLOUDBASE_MASTER_KEY_NEXT}}',
    },
}

/**
 * 各函数实际读取的环境变量白名单：health 只经 shared/config-probe 读主密钥与签名窗口，
 * 其余微信业务参数对它无意义；按函数裁剪，避免无关配置扩散到不需要的函数。
 * 新增函数必须显式登记，未登记即构建失败，禁止默认注入全部变量。
 */
const functionEnvAllowList = {
    health: ['CLOUDBASE_MASTER_KEY', 'CLOUDBASE_MASTER_KEY_NEXT'],
    cloudbase: [
        'CLOUDBASE_REGION',
        'CLOUDBASE_ENV_ID',
        'CLOUDBASE_APIKEY',
        'CLOUDBASE_MASTER_KEY',
        'CLOUDBASE_MASTER_KEY_NEXT',
    ],
    wechat: [
        'CLOUDBASE_REGION',
        'CLOUDBASE_ENV_ID',
        'CLOUDBASE_APIKEY',
        'CLOUDBASE_MASTER_KEY',
        'CLOUDBASE_MASTER_KEY_NEXT',
    ],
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
const missingRequiredKeys = findMissingRequiredKeys(envValues)
if (missingRequiredKeys.length > 0) {
    throw new Error(`[build] .env 必填项为空：${missingRequiredKeys.join('、')}；请补齐后重试`)
}

resetDistDirectory(projectRoot, distRoot)
await generateActionManifest({ functionsRoot, projectRoot, rootRequire })

for (const functionName of functionNames) {
    const deployDir = path.join(distRoot, functionName)
    mkdirSync(deployDir, { recursive: true })
    const bundlePath = path.join(deployDir, 'index.js')

    const allowList = functionEnvAllowList[functionName]
    if (allowList === undefined) {
        throw new Error(`[build] ${functionName}/ 未在 functionEnvAllowList 登记，拒绝以「注入全部变量」方式构建；请显式声明该函数需要的环境变量`)
    }
    // 配置展开必须完整：残留模板会把字面量带进产物，导致函数启动即配置非法。
    const { values: expandedEnvVariables, unresolvedKeys } = buildFunctionEnvVariables(
        functionDefaults.envVariables,
        allowList,
        expandEnv,
    )
    if (unresolvedKeys.length > 0) {
        throw new Error(
            `[build] ${functionName}/ 存在未展开的环境变量模板：${unresolvedKeys.join('、')}；请在 .env 中补齐后重试`,
        )
    }

    // CLI 3.9.5 通过 cloudbaserc.json 的 envVariables 部署会触发平台「保留环境变量不可修改」错误，
    // 故配置改由构建期以 process.env 赋值注入产物；cloudbaserc.json 不再声明 envVariables。
    const envInjection = Object.entries(expandedEnvVariables)
        .map(([key, value]) => `process.env[${JSON.stringify(key)}]=${JSON.stringify(value)};`)
        .join('')
    const bundleBanner = `/* runtime-manifest:${manifestHash} */\n${envInjection}\n`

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
        banner: { js: bundleBanner },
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
            banner: { js: bundleBanner },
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
        if (skipped.length > 0) {
            throw new Error(`[build] ${functionName}/ 无法解析依赖：${skipped.join('、')}；缺包只会在运行时暴露，构建中止`)
        }
        const { bytes, count } = materializeDependencies(resolved, path.join(deployDir, 'node_modules'))
        dependencySummary = `${count} 个包 / ${(bytes / 1024 / 1024).toFixed(2)} MiB`
    }

    const functionDefaultsForConfig = Object.fromEntries(
        Object.entries(functionDefaults).filter(([key]) => key !== 'envVariables'),
    )
    writeFileSync(path.join(deployDir, 'package.json'), manifestTextOf(`${functionName}-deploy`))
    writeFileSync(
        path.join(deployDir, 'cloudbaserc.json'),
        `${JSON.stringify({
            envId: expandedEnvId,
            functionRoot: '.',
            functions: [{
                name: functionName,
                handler: 'index.main',
                ...functionDefaultsForConfig,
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

// 根目录 cloudbaserc.json：声明函数清单与统一函数的网关路由（供声明式部署与工具读取）。
// Web 函数（health/wechat）的访问路径由首次部署的 `--httpFn --path` 自动创建，不在此重复声明；
// 统一函数（cloudbase）是 Event 形态，其 /cloudbase 路由改由 gateway.routes 声明式创建，
// 因为 CLI 3.9.5 的 routes add 已拒绝在通配域名 * 下手工新建路由。
// 根配置不承载 envVariables：展开值会把真实主密钥带进版本库，模板又会被声明式部署当作字面量，
// 环境变量统一由 dist/<函数名>/cloudbaserc.json（构建期展开、不入版本库）提供。
const gatewayRoutes = Object.entries(SCF_ROUTE_BINDINGS).flatMap(([name, paths]) =>
    paths.map((routePath) => ({ path: routePath, target: `function:${name}` })),
)
const config = buildRootConfig({ envId: expandedEnvId, functionNames, functionDefaults, gatewayRoutes })
writeFileSync(configPath, `${JSON.stringify(config, null, 4)}\n`, 'utf8')
console.log(`[build] cloudbaserc.json 已生成，包含 ${functionNames.length} 个函数`)
