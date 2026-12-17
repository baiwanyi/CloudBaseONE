/**
 * 云函数部署脚本：自检通过后逐个进入 .cloudbase/<fn>/ 执行 fn deploy --dir . --force，
 * 部署后对 Event 函数同步定时触发器（fn detail 静默查询 + fn trigger delete/create 对齐）。
 * 复用约定：prepare-env 与 build 之后调用；包自检复用 verify-bundle.mjs 的同一套判据；
 * CLI 用 require.resolve('@cloudbase/cli') 定位，规避 Windows npx shim；
 * 定时触发器差异计算与命令执行复用 deploy/lib/timer-triggers 的纯函数。
 * 关键约束：同名函数用 --force 覆盖部署，不删除旧函数与路由——上传或路由校正失败时旧服务继续可用；
 * 显式传 --install-dependency false，查询与路由命令显式带 -e envId（fn 命令不支持该参数，
 * 环境由 cwd 下 cloudbaserc.json 提供），所有 CLI 调用设超时避免挂起；
 * 自检不通过时不上传任何函数；Web 函数始终传 --httpFn，--path 仅在路由不存在时传（避免路径占用报错）；
 * 部署后校验路由为 WEB_SCF + $LATEST + 透传，不符则 edit 校正；任一环节失败即以非零码退出；
 * 定时触发器期望取自根 cloudbaserc.json 的 triggers，只管理 timer 类型；fn detail 输出含环境变量，
 * 查询必须静默执行且原文不得打印或落日志；触发器同步失败计入该函数结果但不中断其余函数；
 * --only <a,b> 只部署指定函数，用于分批上线；未匹配到任何产物时直接报错，不做静默降级。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { verifyBundles } from '../build/verify-bundle.mjs'
import { applyTimerTriggerDiff, parseDetailTimerTriggers, readTimerTriggerPlans } from './lib/timer-triggers.mjs'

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

/** 读取根配置中的定时触发器期望：按函数名索引，无 triggers 的函数为空数组 */
function readTriggerPlans() {
    const config = JSON.parse(readFileSync(rootConfigPath, 'utf8'))
    return readTimerTriggerPlans(config)
}

/** 执行 tcb 子命令但不回显任何输出：仅用于 fn detail，避免详情中的环境变量泄漏到日志 */
function runCliSilent(cliEntry, args, cwd) {
    const result = spawnSync(process.execPath, [cliEntry, ...args], {
        cwd,
        encoding: 'utf8',
        timeout: cliTimeoutMs,
        env: { ...process.env },
    })
    if (result.error !== undefined && 'code' in result.error && result.error.code === 'ETIMEDOUT') {
        throw new Error(`[deploy] CLI 超时（${cliTimeoutMs}ms）：tcb ${args.join(' ')}`)
    }
    return result
}

/** 查询函数当前绑定的 timer 触发器：fn detail --json 解析，详情原文只读不打印 */
function listTimerTriggers(cliEntry, functionName, envId) {
    const cwd = path.join(distRoot, functionName)
    const result = runCliSilent(cliEntry, ['fn', 'detail', functionName, '-e', envId, '--json'], cwd)
    if (result.status !== 0) {
        throw new Error(`[deploy] 查询函数 ${functionName} 详情失败（exit ${String(result.status)}），无法同步定时触发器`)
    }
    let detail
    try {
        detail = JSON.parse(result.stdout ?? '')
    } catch {
        throw new Error(`[deploy] 函数 ${functionName} 详情不是合法 JSON，无法同步定时触发器`)
    }
    return parseDetailTimerTriggers(detail, functionName)
}

/** 同步单个函数的定时触发器：查询现状后按期望创建/删除，异常由调用方隔离到该函数 */
async function syncTimerTriggers(functionName, expected, cliEntry, envId) {
    const cwd = path.join(distRoot, functionName)
    const existing = listTimerTriggers(cliEntry, functionName, envId)
    return applyTimerTriggerDiff({
        functionName,
        envId,
        existing,
        expected,
        run: (args) => runCli(cliEntry, args, cwd).status === 0,
    })
}

/** 查询网关路由表：按路径索引完整路由对象，用于类型校正 */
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
 * 同名函数直接 --force 覆盖，不删除旧函数与路由，上传失败时线上服务保持可用；
 * 带 scf_bootstrap 的产物始终传 --httpFn，--path 仅在路由不存在时传；部署后校正路由为 WEB_SCF + $LATEST + 透传。
 */
async function deployAll(functionNames, cliEntry, envId, isDryRun = false) {
    const triggerPlans = readTriggerPlans()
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
            console.log(`  [${name}] tcb ${args.join(' ')}`)
            if (isWebBundle) {
                console.log('           路由已存在时省略 --path，避免路径占用报错')
            }
            console.log(`           cwd = .cloudbase/${name}（${isWebBundle ? 'Web 函数' : 'Event 函数'}）`)
            if (!isWebBundle) {
                const triggerPlan = triggerPlans.get(name) ?? []
                if (triggerPlan.length === 0) {
                    console.log('           定时触发器：无（部署时会清理云端多余的 timer 触发器）')
                } else {
                    for (const trigger of triggerPlan) {
                        console.log(`           定时触发器：${trigger.name} → ${trigger.schedule}`)
                        console.log(`           tcb fn trigger create ${name} --trigger-name ${trigger.name} --cron "${trigger.schedule}" -e <envId>`)
                    }
                }
            }
        }
        console.log('[dry-run] 产物自检已通过；实际部署请去掉 --dry-run')
        return
    }
    const gatewayRoutes = listGatewayRoutes(cliEntry, envId)
    const results = []
    for (const name of functionNames) {
        const cwd = path.join(distRoot, name)
        const isWebBundle = existsSync(path.join(cwd, 'scf_bootstrap'))
        const routePath = `/${name}`
        const routeExists = gatewayRoutes.has(routePath)

        // fn deploy 无 -e 参数，环境由 cwd 下 .cloudbase/<fn>/cloudbaserc.json 提供；
        // 路由已存在时不能传 --path，否则 CLI 创建路由会报路径占用
        const args = ['fn', 'deploy', name, '--dir', '.', '--force', '--install-dependency', 'false', '--yes']
        if (isWebBundle) {
            args.push('--httpFn')
            if (!routeExists) {
                args.push('--path', routePath)
            }
        }
        const result = runCli(cliEntry, args, cwd)

        let routeStatus = null
        if (result.status === 0 && isWebBundle) {
            routeStatus = syncWebRoute(name, cliEntry, envId)
        }
        let triggerStatus = null
        if (result.status === 0 && !isWebBundle) {
            try {
                triggerStatus = await syncTimerTriggers(name, triggerPlans.get(name) ?? [], cliEntry, envId)
            } catch (error) {
                console.error(`[deploy] ${name} 定时触发器同步失败：${error instanceof Error ? error.message : String(error)}`)
                triggerStatus = { ok: false, created: [], deleted: [], kept: [] }
            }
        }
        const isFunctionOk = result.status === 0
            && (routeStatus === null || routeStatus.ok)
            && (triggerStatus === null || triggerStatus.ok)
        results.push({
            name,
            exitCode: result.status,
            status: isFunctionOk ? 0 : 1,
            routeStatus,
            triggerStatus,
        })
    }

    console.log('\n===== 部署结果汇总 =====')
    for (const result of results) {
        const label = result.status === 0
            ? '成功'
            : result.exitCode === 0
                ? '触发器同步失败'
                : `失败（exit ${String(result.exitCode)}）`
        const routeLabel = result.routeStatus === null
            ? ''
            : `，路由${result.routeStatus.action}${result.routeStatus.ok ? '✔' : '✖'}`
        const triggerLabel = result.triggerStatus === null
            ? ''
            : `，触发器同步${result.triggerStatus.ok ? '✔' : '✖'}（新建 ${String(result.triggerStatus.created.length)} / 删除 ${String(result.triggerStatus.deleted.length)} / 保留 ${String(result.triggerStatus.kept.length)}）`
        console.log(`${result.status === 0 ? '✔' : '✖'} ${result.name}: ${label}${routeLabel}${triggerLabel}`)
    }
    if (results.some((result) => result.status !== 0)) {
        process.exitCode = 1
    }
}

/** 解析 --only 过滤：支持 --only a,b，未指定时返回空数组表示全量部署 */
function readOnlyFilter(argv) {
    const names = []
    for (let index = 0; index < argv.length; index += 1) {
        if (argv[index] !== '--only') continue
        const value = argv[index + 1]
        if (typeof value !== 'string' || value.startsWith('-')) {
            throw new Error('[deploy] --only 缺少函数名，例：--only health')
        }
        names.push(...value.split(',').map((item) => item.trim()).filter((item) => item.length > 0))
        index += 1
    }
    return names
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
    const onlyNames = readOnlyFilter(process.argv.slice(2))
    const targets = onlyNames.length === 0 ? functionNames : functionNames.filter((name) => onlyNames.includes(name))
    const unmatched = onlyNames.filter((name) => !functionNames.includes(name))
    if (unmatched.length > 0) {
        throw new Error(`[deploy] --only 指定的函数未找到对应产物：${unmatched.join('、')}（已构建：${functionNames.join('、')}）`)
    }
    const cliEntry = resolveCliEntry()
    const envId = readEnvId()
    const isDryRun = process.argv.includes('--dry-run')
    console.log(`\n[deploy] 使用 CLI：${cliEntry}${isDryRun ? '（dry-run）' : ''}`)
    console.log(`[deploy] 目标函数（${String(targets.length)}）：${targets.join('、')}`)
    await deployAll(targets, cliEntry, envId, isDryRun)
}
