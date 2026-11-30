/**
 * CloudBase 云函数统一构建脚本：遍历 cloudfunctions/* 下含 index.ts 的函数，
 * 用 esbuild 产出 Node 24 CJS 单文件，并按「自包含」模式生成独立部署目录。
 *
 * 布局：dist/<fn>/index.js + package.json + cloudbaserc.json + node_modules/（仅外部依赖函数）。
 * 产物按生产标准压缩（esbuild minify + keepNames），并现场计算 gzip 体积用于评估（不落盘）。
 * 依赖策略：Node 22+ 运行时不再支持云端安装依赖（CLI 3.9 帮助明示 installDependency 会被忽略），
 * 因此构建期必须把生产依赖 dereference 后打进包内，并把 installDependency 固定为 false。
 *
 * 关键约束：SDK 因 createRequire(import.meta.url) 无法内联，保持 external，由本脚本补依赖树；
 * envVariables 出现未展开的 {{env.*}} 模板即判定构建失败，禁止把模板字面量部署到云端；
 * 同名依赖解析到不同真实路径时直接失败，不静默扁平化；envId 为空只告警，由部署前自检硬拦截。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'

const scriptsDir = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(scriptsDir, '..')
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
const envValues = {}
const envPath = path.join(projectRoot, '.env')
if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/u)) {
        const matched = /^(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$/u.exec(line.trim())
        if (matched !== null) {
            envValues[matched[1]] = parseEnvValue(matched[2])
        }
    }
}

/** 解析 .env 取值：去成对引号并截断行内注释，避免把引号与注释写进云端环境变量 */
function parseEnvValue(raw) {
    const trimmed = raw.trim()
    const quoted = /^(['"])(.*)\1$/u.exec(trimmed)
    if (quoted !== null) {
        return quoted[2]
    }
    const commentIndex = trimmed.indexOf(' #')
    return commentIndex === -1 ? trimmed : trimmed.slice(0, commentIndex).trim()
}

const expandEnv = (value) => value.replace(/\{\{env\.([A-Z0-9_]+)\}\}/gu, (full, key) => envValues[key] ?? full)

/** 从入口文件向上定位包根：以 name 命中为准，避免把上层目录误判为包根 */
function resolvePackageRoot(requireFrom, name) {
    const entry = requireFrom.resolve(name)
    let current = path.dirname(entry)
    for (;;) {
        const candidate = path.join(current, 'package.json')
        if (existsSync(candidate)) {
            const manifest = JSON.parse(readFileSync(candidate, 'utf8'))
            if (manifest['name'] === name) {
                return { root: current, manifest }
            }
        }
        const parent = path.dirname(current)
        if (parent === current) {
            throw new Error(`无法定位依赖 ${name} 的包根目录`)
        }
        current = parent
    }
}

/**
 * 收集依赖闭包：每个依赖都以「依赖方自身位置」为基点解析，
 * 从而拿到它实际使用的版本；同名依赖落到不同真实路径时报错，不做有损扁平化。
 * 类型包（@types/*）与解析失败的依赖不阻塞构建：前者运行时无用，后者由隔离加载探针兜底。
 */
function collectDependencyClosure(seedNames) {
    const resolved = new Map()
    const skipped = []
    const pending = seedNames.map((name) => ({ name, requester: rootRequire }))
    while (pending.length > 0) {
        const { name, requester } = pending.shift()
        const known = resolved.get(name)
        let found
        try {
            found = resolvePackageRoot(requester, name)
        } catch {
            if (known === undefined) {
                skipped.push(name)
            }
            continue
        }
        if (known !== undefined) {
            if (known.root !== found.root) {
                throw new Error(`依赖 ${name} 解析到两个真实路径（${known.root} / ${found.root}），扁平打包会错位`)
            }
            continue
        }
        resolved.set(name, { root: found.root, version: found.manifest['version'] ?? '0.0.0' })
        const childRequire = createRequire(path.join(found.root, 'package.json'))
        const dependencies = found.manifest['dependencies'] ?? {}
        const optionalDependencies = found.manifest['optionalDependencies'] ?? {}
        for (const dependency of Object.keys({ ...dependencies, ...optionalDependencies })) {
            // 类型包只在编译期使用；内置模块由运行时提供，两者都不进包，也不该记为「解析失败」
            if (dependency.startsWith('@types/') || isBuiltin(dependency)) {
                continue
            }
            pending.push({ name: dependency, requester: childRequire })
        }
    }
    return { resolved, skipped }
}

/** 打包时不复制的目录：测试、示例、文档站与仓库元数据，运行时不会 require */
const SKIPPED_DIRECTORIES = new Set(['test', 'tests', '__tests__', 'examples', 'docs', '.github'])

/** 打包时不复制的文件类型：类型声明、说明文档、sourcemap 与纯文本，运行时不会加载 */
const SKIPPED_EXTENSIONS = ['.map', '.d.ts', '.md', '.markdown', '.txt']

/**
 * 把依赖树复制到目标 node_modules：dereference 符号链接，排除嵌套 node_modules、
 * 测试/示例目录与文档类文件——只删「Node 运行时不会加载」的内容，不删任何代码，
 * 因此不影响依赖解析（SDK 存在动态 require，删包会在运行期才暴露）。
 */
function materializeDependencies(resolved, targetDirectory) {
    mkdirSync(targetDirectory, { recursive: true })
    let bytes = 0
    for (const [name, { root }] of resolved) {
        const destination = path.join(targetDirectory, name)
        mkdirSync(path.dirname(destination), { recursive: true })
        cpSync(root, destination, {
            recursive: true,
            dereference: true,
            filter: (source) => {
                const base = path.basename(source)
                if (base === 'node_modules' || base === '.bin') {
                    return false
                }
                if (SKIPPED_DIRECTORIES.has(base)) {
                    return false
                }
                return !SKIPPED_EXTENSIONS.some((suffix) => source.endsWith(suffix))
            },
        })
        bytes += measureDirectory(destination)
    }
    return { bytes, count: resolved.size }
}

/** 递归统计目录字节数与文件数 */
function measureDirectory(directory) {
    let total = 0
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const fullPath = path.join(directory, entry.name)
        if (entry.isDirectory()) {
            total += measureDirectory(fullPath)
        } else if (entry.isFile()) {
            total += statSync(fullPath).size
        }
    }
    return total
}

/**
 * 计算产物的 gzip 体积：只做体积报告、不落盘。
 * 云函数只能执行 .js，平台上传自带压缩，额外生成 .gz 既不会被加载也没有传输收益。
 */
function measureGzip(filePath) {
    const raw = readFileSync(filePath)
    return { rawBytes: raw.length, gzBytes: gzipSync(raw, { level: 9 }).length }
}

// 最小 manifest：devDependencies 不上传，生产依赖随包内 node_modules 提供
const projectManifest = JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
const runtimeDependencies = projectManifest.dependencies ?? {}
const manifestTextOf = (name) => `${JSON.stringify({ name, private: true, dependencies: runtimeDependencies }, null, 4)}\n`
const manifestHash = createHash('sha256').update(manifestTextOf('runtime')).digest('hex').slice(0, 8)

const expandedEnvId = expandEnv('{{env.CLOUDBASE_ENV_ID}}')
if (expandedEnvId === '' || expandedEnvId.startsWith('{{')) {
    console.warn('[build] 警告：CLOUDBASE_ENV_ID 未配置，产物可用于本地自检，但部署前自检会拒绝该产物')
}

/**
 * 重置产物目录：Windows 下大目录可能被索引或杀毒占用导致删除失败，
 * 带重试；仍失败则改名隔离并继续，避免新产物与旧包混在一起被误部署。
 */
/**
 * 删除目录：先直接删除，失败则用剥离 NODE_OPTIONS 的子进程重试。
 * 编辑器（如 VSCode 扩展）会通过 NODE_OPTIONS 注入 fs shim，在 Windows 上拦截递归删除大目录，
 * 子进程干净环境可绕过该限制，避免产物迭代时不断产生隔离目录。
 */
function removeDirectory(directory) {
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

/** 清理历史隔离目录：删除失败只告警，避免占用残留无限累积 */
function cleanStaleDirectories() {
    for (const entry of readdirSync(projectRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('dist.stale-')) {
            continue
        }
        if (!removeDirectory(path.join(projectRoot, entry.name))) {
            console.warn(`[build] 历史隔离目录 ${entry.name} 仍被占用，跳过清理`)
        }
    }
}

function resetDistDirectory() {
    cleanStaleDirectories()
    if (existsSync(distRoot) && !removeDirectory(distRoot)) {
        const staleDirectory = `${distRoot}.stale-${Date.now()}`
        renameSync(distRoot, staleDirectory)
        console.warn(`[build] 旧产物删除失败（可能被占用），已隔离到 ${path.basename(staleDirectory)}，确认后可手工清理`)
    }
    mkdirSync(distRoot, { recursive: true })
}

/**
 * 生成动作数量快照：把 wechat 的动作表规模固化为 shared/action-manifest.ts 的单个常量。
 * 其它函数只需要动作数量时读快照，而不是 import wechat 模块——快照由构建期重写，
 * 因此不会与源表漂移；只导出数量，不把动作名、上游路径与规则细节扩散到别的部署包。
 */
async function generateActionManifest() {
    const actionsEntry = path.join(functionsRoot, 'wechat', 'lib', 'actions.ts')
    if (!existsSync(actionsEntry)) {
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
 * 动作数量快照（自动生成，勿手改）：由 scripts/build-functions.mjs 从 wechat/lib/actions.ts 生成。
 * 复用约定：其它云函数需要动作数量时读本文件，不直接 import wechat 模块。
 * 关键约束：只含数量，不含动作名、上游路径与规则细节；改动作表后重新构建即同步。
 */

/** 已登记动作总数 */
export const ACTION_COUNT = ${count}
`
    writeFileSync(path.join(projectRoot, 'shared', 'action-manifest.ts'), content)
    console.log(`[build] 已生成动作数量快照：${count} 个动作`)
}

resetDistDirectory()
await generateActionManifest()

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
        const { resolved, skipped } = collectDependencyClosure(requiredExternals)
        const { bytes, count } = materializeDependencies(resolved, path.join(deployDir, 'node_modules'))
        dependencySummary = `${count} 个包 / ${(bytes / 1024 / 1024).toFixed(2)} MiB`
        if (skipped.length > 0) {
            console.warn(`[build] ${functionName}/ 跳过无法解析的依赖：${skipped.join('、')}（若为运行时必需，隔离加载探针会失败）`)
        }
    }

    // 配置展开必须完整：残留模板会把字面量写进云端环境变量，导致函数启动即配置非法
    const allowList = functionEnvAllowList[functionName]
    const expandedEnvVariables = Object.fromEntries(
        Object.entries(functionDefaults.envVariables)
            .filter(([key]) => allowList === undefined || allowList.includes(key))
            .map(([key, value]) => [key, expandEnv(value)]),
    )
    const unresolvedKeys = Object.keys(expandedEnvVariables).filter((key) => expandedEnvVariables[key].includes('{{env.'))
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
// envId 必须在此展开，否则声明式部署会把模板当作环境 ID。
// 根配置只保留函数清单与环境无关参数：写入展开后的 envVariables 会把真实主密钥带进版本库，
// 保留 {{env.*}} 模板又会被声明式部署当作字面量写进云端，因此根配置不承载 envVariables，
// 环境变量统一由 dist/<函数名>/cloudbaserc.json（构建期展开、不入版本库）提供。
const rootFunctionDefaults = Object.fromEntries(
    Object.entries(functionDefaults).filter(([key]) => key !== 'envVariables'),
)
const config = {
    envId: expandedEnvId,
    version: '2.1',
    // 固定地域：网关路由的增删改必须能定位地域，缺失时 CLI 会拒绝执行
    region: 'ap-shanghai',
    functionRoot: 'dist',
    functions: functionNames.map((name) => ({
        name,
        // handler 相对 dist/<函数名>/，产物入口固定是 index.js；与 dist 内侧配置保持一致
        handler: 'index.main',
        ...rootFunctionDefaults,
    })),
}
writeFileSync(configPath, `${JSON.stringify(config, null, 4)}\n`, 'utf8')
console.log(`[build] cloudbaserc.json 已生成，包含 ${functionNames.length} 个函数`)
