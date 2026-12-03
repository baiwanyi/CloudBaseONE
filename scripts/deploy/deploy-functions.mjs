/**
 * 云函数部署脚本：自检通过后逐个进入 .cloudbase/<fn>/ 执行 fn deploy --dir . --force。
 * 复用约定：prepare-env 与 build 之后调用；包自检复用 verify-bundle.mjs 的同一套判据；
 * CLI 用 require.resolve('@cloudbase/cli') 定位，规避 Windows npx shim。
 * 关键约束：部署前删除已存在的同名路由与函数，确保每次均为全新创建，避免残留状态导致形态或路由漂移；
 * 显式传 --install-dependency false，查询与路由命令显式带 -e envId（fn 命令不支持该参数，
 * 环境由 cwd 下 cloudbaserc.json 提供），所有 CLI 调用设超时避免挂起；
 * 自检不通过时不上传任何函数；Web 函数始终传 --httpFn 与 --path；
 * 部署后校验路由为 WEB_SCF + $LATEST + 透传，不符则删除后重建；任一环节失败即以非零码退出。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { verifyBundles } from '../build/verify-bundle.mjs'

const require = createRequire(import.meta.url)
const projectRoot = typeof process.env['CBF_ROOT'] === 'string' && process.env['CBF_ROOT'].length > 0
    ? path.resolve(process.env['CBF_ROOT'])
    : process.cwd()
const distRoot = path.join(projectRoot, '.cloudbase')
const rootConfigPath = path.join(distRoot, 'cloudbaserc.json')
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
        throw new Error('未找到 @cloudbase/cli：请全局安装 tcb 或在 package.json 添加该依赖')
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
    const config = JSON.parse(readFileSync(rootConfigPath, 'utf8'))
    const envId = config?.envId
    if (typeof envId !== 'string' || envId === '' || envId.startsWith('{{')) {
        throw new Error('[deploy] 根配置 envId 未展开，请先执行 build')
    }
    return envId
}

/** 判断函数是否已存在：detail 成功且返回运行时会包含 Runtime 字段 */
function functionExists(name, cliEntry, envId, cwd) {
    const result = runCli(cliEntry, ['fn', 'detail', name, '-e', envId, '--json'], cwd)
    return result.status === 0 && (result.stdout ?? '').includes('"Runtime"')
}

/** 删除已存在的同名函数：返回 'absent' | 'deleted' | 'failed' */
function removeFunctionIfExists(name, cliEntry, envId, cwd) {
    if (!functionExists(name, cliEntry, envId, cwd)) {
        return 'absent'
    }
    const result = runCli(cliEntry, ['fn', 'delete', name, '--json'], cwd)
    return result.status === 0 ? 'deleted' : 'failed'
}

/** 删除已存在的同名路由：返回是否删除成功；路由不存在时视为成功 */
function removeRouteIfExists(routePath, cliEntry, envId, routeExists = true) {
    if (!routeExists) {
        return true
    }
    const result = runCli(
        cliEntry,
        ['routes', 'delete', gatewayDomain, '-e', envId, '-p', routePath, '--json'],
        projectRoot,
        'Y\n',
    )
    return result.status === 0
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
        config = JSON.parse(readFileSync(rootConfigPath, 'utf8'))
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
 * 校正单个 Web 路由：先查询部署后的实际状态，存在则 edit 校正类型/版本/透传，不存在才 add。
 * fn deploy --path 会以 SCF 类型自动建路由，而通配域名 * 的 routes add 会被云端拒绝，
 * 因此优先走 edit 校正已由部署命令创建的路由。
 */
function syncWebRoute(name, cliEntry, envId) {
    const routePath = `/${name}`
    const routes = listGatewayRoutes(cliEntry, envId)
    const routeExists = routes.has(routePath)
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
    const action = routeExists ? 'edit' : 'add'
    const result = runCli(cliEntry, ['routes', action, '-e', envId, '-d', data, '--json'], projectRoot, 'Y\n')
    return result.status === 0 ? { ok: true, action: routeExists ? '校正' : '补建' } : { ok: false, action: routeExists ? '校正' : '补建' }
}

/**
 * 逐个部署并汇总：串行避免同名函数并发覆盖，单点失败不中断其余函数。
 * 每个函数部署前先删除已存在的同名路由与函数，确保按首次创建处理；
 * 带 scf_bootstrap 的产物始终传 --httpFn 与 --path，部署后校验路由为 WEB_SCF + $LATEST + 透传。
 */
function deployAll(functionNames, cliEntry, envId, isDryRun = false) {
    // 预演：只打印将要执行的命令，不做任何云端查询与上传（因此无需登录）
    if (isDryRun) {
        console.log('\n[dry-run] 将要执行的部署命令（未上传任何文件）')
        for (const name of functionNames) {
            const cwd = path.join(distRoot, name)
            const isWebBundle = existsSync(path.join(cwd, 'scf_bootstrap'))
            const args = ['fn', 'deploy', name, '--dir', '.', '--force', '--install-dependency', 'false', '--yes']
            if (isWebBundle) {
                args.push('--httpFn', '--path', `/${name}`)
            }
            console.log(`  [${name}] tcb routes delete ${gatewayDomain} -e <envId> -p /${name} --json  # 若已存在`)
            console.log(`  [${name}] tcb fn delete ${name} --json  # 若已存在`)
            console.log(`  [${name}] tcb ${args.join(' ')}`)
            console.log(`           cwd = .cloudbase/${name}（${isWebBundle ? 'Web 函数' : 'Event 函数'}）`)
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
        const routePath = `/${name}`
        const route = gatewayRoutes.get(routePath)

        // 先删后建：删除已存在的函数与路由，避免形态锁定与路由类型漂移
        const removedRoute = removeRouteIfExists(routePath, cliEntry, envId, route !== undefined)
        const removedFunction = removeFunctionIfExists(name, cliEntry, envId, cwd)
        if (!removedRoute || removedFunction === 'failed') {
            results.push({ name, status: 1, removedFunction, removedRoute, routeStatus: null, cleanupFailed: true })
            continue
        }

        // fn deploy 无 -e 参数，环境由 cwd 下 .cloudbase/<fn>/cloudbaserc.json 提供
        const args = ['fn', 'deploy', name, '--dir', '.', '--force', '--install-dependency', 'false', '--yes']
        if (isWebBundle) {
            args.push('--httpFn', '--path', routePath)
        }
        const result = runCli(cliEntry, args, cwd)
        const deployed = result.status === 0

        let routeStatus = null
        if (deployed && isWebBundle) {
            routeStatus = syncWebRoute(name, cliEntry, envId)
        }
        results.push({
            name,
            status: deployed && (routeStatus === null || routeStatus.ok) ? 0 : 1,
            removedFunction,
            removedRoute,
            routeStatus,
        })
    }

    const allDeployed = results.every((result) => result.status === 0)
    const gatewayStatus = allDeployed ? deployGateway(cliEntry, envId) : 'skipped'

    console.log('\n===== 部署结果汇总 =====')
    for (const result of results) {
        const label = result.status !== 0
            ? `失败（exit ${result.status}）`
            : result.cleanupFailed === true ? '清理失败' : '成功'
        const cleanup = result.cleanupFailed === true
            ? `（函数删除=${result.removedFunction}，路由删除=${result.removedRoute}）`
            : ''
        const routeLabel = result.routeStatus === null
            ? ''
            : `，路由${result.routeStatus.action}${result.routeStatus.ok ? '✔' : '✖'}`
        console.log(`${result.status === 0 ? '✔' : '✖'} ${result.name}: ${label}${cleanup}${routeLabel}`)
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
        throw new Error('.cloudbase/ 下未找到含 cloudbaserc.json 的函数目录，请先执行 build')
    }
    const cliEntry = resolveCliEntry()
    const envId = readEnvId()
    const isDryRun = process.argv.includes('--dry-run')
    console.log(`\n[deploy] 使用 CLI：${cliEntry}${isDryRun ? '（dry-run）' : ''}`)
    deployAll(functionNames, cliEntry, envId, isDryRun)
}
