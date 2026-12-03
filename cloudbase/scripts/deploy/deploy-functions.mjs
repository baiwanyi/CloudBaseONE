/**
 * 云函数部署脚本：自检通过后逐个进入 dist/<fn>/ 执行 fn deploy --dir . --force。
 * 复用约定：prepare-env 与 build 之后调用；包自检复用 verify-bundle.mjs 的同一套判据；
 * CLI 用 require.resolve('@cloudbase/cli') 定位，规避 Windows npx shim。
 * 关键约束：显式传 --install-dependency false，查询类命令显式带 -e envId（fn deploy 不支持该参数，
 * 环境由 cwd 下 cloudbaserc.json 提供），所有 CLI 调用设超时避免挂起；
 * 自检不通过时不上传任何函数；--httpFn 按函数形态判定、--path 按路由占用判定，互不耦合；
 * 部署后校验 Web 路由存在且为 WEB_SCF + 透传（版本 $LATEST 或平台默认），缺失补建、类型漂移校正；
 * 任一环节失败即以非零码退出，汇总结果区分「跳过」与「失败」，不掩盖部分失败。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyBundles } from '../build/verify-bundle.mjs'

const require = createRequire(import.meta.url)
const scriptsDir = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(scriptsDir, '../..')
const distRoot = path.join(projectRoot, 'dist')
const cliTimeoutMs = 120000
const gatewayDomain = '*'

/** 定位 tcb CLI：优先项目本地依赖，回退 npm 全局安装（Windows 下不走 .cmd shim） */
function resolveCliEntry() {
    try {
        return require.resolve('@cloudbase/cli/bin/tcb')
    } catch {
        const globalRoot = process.env['AppData'] === undefined ? null : path.join(process.env['AppData'], 'npm', 'node_modules')
        if (globalRoot !== null) {
            const candidate = path.join(globalRoot, '@cloudbase', 'cli', 'bin', 'tcb')
            if (existsSync(candidate)) {
                return candidate
            }
        }
        throw new Error('未找到 @cloudbase/cli：请全局安装 tcb 或在 cloudbase/package.json 添加该依赖')
    }
}

/** 统一执行 tcb 子命令：显式环境、超时与超时诊断；routes add/edit 需向 stdin 确认 */
function runCli(cliEntry, args, cwd, input) {
    const result = spawnSync(process.execPath, [cliEntry, ...args], {
        cwd,
        encoding: 'utf8',
        timeout: cliTimeoutMs,
        env: { ...process.env },
        ...(input === undefined ? {} : { input }),
    })
    if (result.error !== undefined && 'code' in result.error && result.error.code === 'ETIMEDOUT') {
        throw new Error(`[deploy] CLI 超时（${cliTimeoutMs}ms）：tcb ${args.join(' ')}`)
    }
    process.stdout.write(result.stdout ?? '')
    process.stderr.write(result.stderr ?? '')
    return result
}

/** 列出已构建的函数目录：以 cloudbaserc.json 作为产物就绪标志 */
function listDeployTargets() {
    return readdirSync(distRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(path.join(distRoot, entry.name, 'cloudbaserc.json')))
        .map((entry) => entry.name)
}

/** 读取根配置的环境 ID：网关路由查询必须显式指定 -e，不能依赖 CLI 当前选中环境 */
function readEnvId() {
    const config = JSON.parse(readFileSync(path.join(projectRoot, 'cloudbaserc.json'), 'utf8'))
    const envId = config?.envId
    if (typeof envId !== 'string' || envId === '' || envId.startsWith('{{')) {
        throw new Error('[deploy] 根配置 envId 未展开，请先执行 build')
    }
    return envId
}

/** 判断同名函数已存在：--force 下仅接受明确的「函数已存在」提示，不把路由冲突等错误当成功 */
function isAlreadyExists(output) {
    return /function\s+.*\s+already\s+exist|functions?\s+already\s+exist|函数已存在|ALREADY_EXIST_FUNCTION|FUNCTION_ALREADY_EXIST/u.test(output)
}

/** 判断函数是否已存在：detail 成功且返回运行时会包含 Runtime 字段 */
function functionExists(name, cliEntry, envId, cwd) {
    const result = runCli(cliEntry, ['fn', 'detail', name, '-e', envId, '--json'], cwd)
    return result.status === 0 && (result.stdout ?? '').includes('"Runtime"')
}

/** 查询网关路由表：按路径索引完整路由对象，用于占用判定与类型校正 */
function listGatewayRoutes(cliEntry, envId) {
    const result = runCli(cliEntry, ['routes', 'list', '-e', envId, '--json'], projectRoot)
    if (result.status !== 0) {
        throw new Error(`[deploy] 查询网关路由失败：${(result.stderr ?? result.stdout ?? '').trim()}`)
    }
    const payload = JSON.parse(result.stdout ?? '')
    const routes = new Map()
    for (const domain of payload?.data?.Domains ?? []) {
        for (const route of domain?.Routes ?? []) {
            if (typeof route?.Path === 'string') {
                routes.set(route.Path, route)
            }
        }
    }
    return routes
}

/** 声明式部署网关路由：仅当根配置声明了 gateway.routes 时执行，避免收敛掉 Web 函数自建的路由 */
function deployGateway(cliEntry, envId) {
    let config
    try {
        config = JSON.parse(readFileSync(path.join(projectRoot, 'cloudbaserc.json'), 'utf8'))
    } catch (error) {
        console.error(`[deploy] 解析根配置失败：${error instanceof Error ? error.message : String(error)}`)
        return 1
    }
    const routes = config?.gateway?.routes
    if (!Array.isArray(routes) || routes.length === 0) {
        console.log('[deploy] 根配置未声明 gateway.routes，跳过声明式网关收敛')
        return 0
    }
    const result = runCli(cliEntry, ['deploy', '--only', 'gateway', '-e', envId, '--json'], projectRoot)
    return result.status ?? 1
}

/**
 * 判断 Web 路由是否符合期望：WEB_SCF + 开启透传 + 上游指向同名函数。
 * 版本接受 $LATEST 或缺失（平台按 $DEFAULT 处理，单版本函数等价）；routes edit 无法补写缺失的版本字段，
 * 严格要求 $LATEST 会导致每次部署重复校正，故以平台实际可表达的状态为准。
 */
function routeMatches(route, name) {
    const version = route?.['UpstreamResourceVersion']
    return route !== undefined
        && route['UpstreamResourceType'] === 'WEB_SCF'
        && route['UpstreamResourceName'] === name
        && (version === '$LATEST' || version === undefined)
        && route['EnablePathTransmission'] === true
}

/** 校正单个 Web 路由：不存在则 add，存在但类型/版本/透传不符则 edit */
function syncWebRoute(name, route, cliEntry, envId) {
    const routePath = `/${name}`
    if (route === undefined) {
        const data = JSON.stringify({
            domain: gatewayDomain,
            routes: [{
                path: routePath,
                upstreamResourceType: 'WEB_SCF',
                upstreamResourceName: name,
                upstreamResourceVersion: '$LATEST',
                enablePathTransmission: true,
            }],
        })
        const result = runCli(cliEntry, ['routes', 'add', '-e', envId, '-d', data, '--json'], projectRoot, 'Y\n')
        return result.status === 0 ? { ok: true, action: '补建' } : { ok: false, action: '补建' }
    }
    const data = JSON.stringify({
        domain: gatewayDomain,
        routes: [{
            path: routePath,
            upstreamResourceType: 'WEB_SCF',
            upstreamResourceName: name,
            upstreamResourceVersion: '$LATEST',
            enablePathTransmission: true,
        }],
    })
    const result = runCli(cliEntry, ['routes', 'edit', '-e', envId, '-d', data, '--json'], projectRoot, 'Y\n')
    return result.status === 0 ? { ok: true, action: '校正' } : { ok: false, action: '校正' }
}

/**
 * 逐个部署并汇总：串行避免同名函数并发覆盖，单点失败不中断其余函数。
 * 带 scf_bootstrap 的产物按 Web 函数部署，--httpFn 与 --path 独立判定：
 * 前者由函数是否已存在决定（形态创建后锁定），后者由路由是否已被占用决定（已占用则复用）。
 * 部署后对 Web 函数校验并同步路由，确保 WEB_SCF + $LATEST + 透传，修复类型漂移与路由缺失。
 */
function deployAll(functionNames, cliEntry, envId, isDryRun = false) {
    // 预演：只打印将要执行的命令，不做任何云端查询与上传（因此无需登录）
    if (isDryRun) {
        console.log('\n[dry-run] 将要执行的部署命令（未上传任何文件）')
        for (const name of functionNames) {
            const cwd = path.join(distRoot, name)
            const isWebBundle = existsSync(path.join(cwd, 'scf_bootstrap'))
            const baseArgs = ['fn', 'deploy', name, '--dir', '.', '--force', '--install-dependency', 'false', '--yes']
            const firstCreationHint = isWebBundle ? ` [首次创建时追加 --httpFn --path /${name}]` : ''
            console.log(`  [${name}] tcb ${baseArgs.join(' ')}${firstCreationHint}`)
            console.log(`           cwd = dist/${name}（${isWebBundle ? 'Web 函数' : 'Event 函数'}）`)
        }
        // 环境 ID 属于敏感标识：只回显前 8 位，避免日志与终端历史泄露完整值
        const maskedEnvId = envId.length > 8 ? `${envId.slice(0, 8)}…` : '***'
        console.log(`  [网关] tcb routes ... -e ${maskedEnvId}（Web 函数部署成功后收敛路由）`)
        console.log('[dry-run] 产物自检已通过；实际部署请去掉 --dry-run')
        return
    }
    const gatewayRoutes = listGatewayRoutes(cliEntry, envId)
    const results = []
    for (const name of functionNames) {
        const cwd = path.join(distRoot, name)
        const isWebBundle = existsSync(path.join(cwd, 'scf_bootstrap'))
        const isFirstCreation = isWebBundle && !functionExists(name, cliEntry, envId, cwd)
        const routePath = `/${name}`
        const route = gatewayRoutes.get(routePath)
        // fn deploy 无 -e 参数，环境由 cwd 下 dist/<fn>/cloudbaserc.json 提供
        const args = ['fn', 'deploy', name, '--dir', '.', '--force', '--install-dependency', 'false', '--yes']
        if (isFirstCreation) {
            args.push('--httpFn')
        }
        if (isWebBundle && route === undefined) {
            args.push('--path', routePath)
        }
        const result = runCli(cliEntry, args, cwd)
        const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
        const alreadyExists = result.status !== 0 && isAlreadyExists(output)
        const deployed = result.status === 0 || alreadyExists

        let routeStatus = null
        if (deployed && isWebBundle) {
            if (routeMatches(route, name)) {
                routeStatus = { ok: true, action: '符合' }
            } else {
                routeStatus = syncWebRoute(name, route, cliEntry, envId)
            }
        }
        results.push({
            name,
            status: deployed && (routeStatus === null || routeStatus.ok) ? 0 : 1,
            isFirstCreation,
            reused: alreadyExists,
            routeStatus,
        })
    }

    const allDeployed = results.every((result) => result.status === 0)
    const gatewayStatus = allDeployed ? deployGateway(cliEntry, envId) : 'skipped'

    console.log('\n===== 部署结果汇总 =====')
    for (const result of results) {
        const label = result.status !== 0
            ? `失败（exit ${result.status}）`
            : result.reused === true ? '已存在，复用' : '成功'
        const routeLabel = result.routeStatus === null
            ? ''
            : `，路由${result.routeStatus.action}${result.routeStatus.ok ? '✔' : '✖'}`
        console.log(`${result.status === 0 ? '✔' : '✖'} ${result.name}: ${label}${routeLabel}`)
    }
    if (gatewayStatus === 'skipped') {
        console.log('⊘ 网关声明式收敛: 未执行（前置部署失败）')
    } else {
        console.log(`${gatewayStatus === 0 ? '✔' : '✖'} 网关声明式收敛: ${gatewayStatus === 0 ? '已收敛' : `失败（exit ${gatewayStatus}）`}`)
    }
    if (results.some((result) => result.status !== 0) || (gatewayStatus !== 'skipped' && gatewayStatus !== 0)) {
        process.exitCode = 1
    }
}

const bundlesVerified = verifyBundles()
if (!bundlesVerified) {
    console.error('\n[deploy] 部署包自检未通过，已中止部署：未上传任何函数')
    process.exitCode = 1
} else {
    const functionNames = listDeployTargets()
    if (functionNames.length === 0) {
        throw new Error('dist/ 下未找到含 cloudbaserc.json 的函数目录，请先执行 build')
    }
    const cliEntry = resolveCliEntry()
    const envId = readEnvId()
    const isDryRun = process.argv.includes('--dry-run')
    console.log(`\n[deploy] 使用 CLI：${cliEntry}${isDryRun ? '（dry-run）' : ''}`)
    deployAll(functionNames, cliEntry, envId, isDryRun)
}
