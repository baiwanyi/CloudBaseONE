/**
 * 云函数部署脚本：自检通过后逐个进入 dist/<fn>/ 执行 fn deploy --dir . --force。
 * 复用约定：prepare-env 与 build 之后调用；包自检复用 verify-bundle.mjs 的同一套判据；
 * CLI 用 require.resolve('@cloudbase/cli') 定位，规避 Windows npx shim。
 * 关键约束：显式传 --install-dependency false（Node 22+ 云端安装会被忽略，依赖必须随包上传）；
 * 自检不通过时不上传任何函数；任一函数部署失败即以非零码退出，汇总结果不掩盖部分失败。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyBundles } from '../build/verify-bundle.mjs'

const require = createRequire(import.meta.url)
const scriptsDir = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(scriptsDir, '../..')
const distRoot = path.join(projectRoot, 'dist')

/**
 * 统一云函数的网关路由：单一别名 /cloudbase 指向 Event 形态的 cloudbase 函数，
 * 函数内再按 /device/* 与 /info 分发。路径变更须同步 README 与客户端基址。
 */
const SCF_ROUTE_BINDINGS = {
    cloudbase: ['/cloudbase'],
}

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

/** 列出已构建的函数目录：以 cloudbaserc.json 作为产物就绪标志 */
function listDeployTargets() {
    return readdirSync(distRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(path.join(distRoot, entry.name, 'cloudbaserc.json')))
        .map((entry) => entry.name)
}

/** 判断云端资源是否已存在：CLI/管控接口的中英文错误都视为幂等成功 */
function isAlreadyExists(output) {
    return /already\s+exist|already\s+created|已存在|资源已存在|ALREADY_EXIST|RESOURCE_EXIST|DuplicateKey|DUPLICATE/u.test(output)
}

/** 读取 HTTP 服务路由列表 */
function listRoutes(cliEntry, cwd) {
    const result = spawnSync(process.execPath, [cliEntry, 'routes', 'list', '--json'], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env },
    })
    if (result.status !== 0) return []
    try {
        const payload = JSON.parse(result.stdout ?? '')
        const domains = payload?.data?.Domains
        return Array.isArray(domains) ? domains : []
    } catch {
        return []
    }
}

/**
 * 补齐指定路径的网关路由。
 * 复用约定：HTTP 函数按函数名挂 `/${name}` 的 WEB_SCF 路由；统一函数按 SCF_ROUTE_BINDINGS
 * 挂多条指向同一函数的 SCF 路由，均保持路径透传，函数内据此分发到不同 API。
 * 关键约束：上游类型或函数名不一致时先删后建，避免 WEB_SCF/SCF 类型锁定导致路由指向旧函数。
 */
function ensureRoute(name, routePath, upstreamType, cliEntry, cwd) {
    const domains = listRoutes(cliEntry, cwd)
    const domain = domains.find((item) => item.Domain === '*') ?? domains.find((item) => item.IsDefault === true)
    if (domain === undefined) return { status: 1, reused: false, output: '未找到 HTTP 服务域名' }

    const existingRoutes = domains.flatMap((item) => (Array.isArray(item.Routes) ? item.Routes : []))
    const existing = existingRoutes.find((item) => item.Path === routePath)
    const route = {
        path: routePath,
        upstreamResourceType: upstreamType,
        upstreamResourceName: name,
        upstreamResourceVersion: '$LATEST',
        enable: true,
        enableAuth: false,
        enableSafeDomain: true,
        enablePathTransmission: true,
    }
    if (existing !== undefined && existing.upstreamResourceName === name && existing.upstreamResourceType === upstreamType) {
        return { status: 0, reused: true }
    }

    let output = ''
    if (existing !== undefined) {
        const deleted = spawnSync(process.execPath, [cliEntry, 'routes', 'delete', domain.Domain, '-p', routePath, '--json'], {
            cwd,
            encoding: 'utf8',
            env: { ...process.env },
        })
        output = `${deleted.stdout ?? ''}\n${deleted.stderr ?? ''}`
        if (deleted.status !== 0 && !isAlreadyExists(output)) {
            return { status: deleted.status ?? 1, reused: false, output }
        }
    }

    const data = JSON.stringify({ domain: domain.Domain, routes: [route] })
    const result = spawnSync(process.execPath, [cliEntry, 'routes', 'add', '--data', data, '--json'], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env },
    })
    output = `${output}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`
    return { status: result.status === 0 || isAlreadyExists(output) ? 0 : result.status ?? 1, reused: false, output }
}

/** 判断函数是否已存在：detail 成功且返回运行时会包含 Runtime 字段 */
function functionExists(name, cliEntry, cwd) {
    const result = spawnSync(process.execPath, [cliEntry, 'fn', 'detail', name, '--json'], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env },
    })
    return result.status === 0 && (result.stdout ?? '').includes('"Runtime"')
}

/**
 * 逐个部署并汇总：串行避免同名函数并发覆盖，单点失败不中断其余函数。
 * 带 scf_bootstrap 的产物按 Web 函数部署；只有首次创建才传 --httpFn --path，
 * 之后重复传会因「路径已被占用」失败，但此时代码其实已更新，错误信息具有误导性。
 * 统一云函数不带 scf_bootstrap，按 Event 形态部署后由 SCF_ROUTE_BINDINGS 绑定多条 HTTP 路径；
 * Event 形态保留 fn invoke 能力，配对码签发借此走 CLI 登录态而非公开网关。
 */
function deployAll(functionNames, cliEntry) {
    const results = []
    for (const name of functionNames) {
        const cwd = path.join(distRoot, name)
        const isWebBundle = existsSync(path.join(cwd, 'scf_bootstrap'))
        const isFirstCreation = isWebBundle && !functionExists(name, cliEntry, cwd)
        const args = [cliEntry, 'fn', 'deploy', name, '--dir', '.', '--force', '--install-dependency', 'false', '--yes']
        if (isFirstCreation) {
            args.push('--httpFn', '--path', `/${name}`)
        }
        const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: { ...process.env } })
        const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
        process.stdout.write(result.stdout ?? '')
        process.stderr.write(result.stderr ?? '')
        const alreadyExists = result.status !== 0 && isAlreadyExists(output)
        const deployStatus = result.status === 0 || alreadyExists ? 0 : result.status ?? 1
        let routeStatus = 0
        let routeReused = true
        if (deployStatus === 0) {
            const bindings = isWebBundle
                ? [{ path: `/${name}`, type: 'WEB_SCF' }]
                : (SCF_ROUTE_BINDINGS[name] ?? []).map((routePath) => ({ path: routePath, type: 'SCF' }))
            for (const binding of bindings) {
                const route = ensureRoute(name, binding.path, binding.type, cliEntry, cwd)
                if (route.status !== 0) routeStatus = route.status
                if (!route.reused) routeReused = false
                if (route.status !== 0) {
                    console.error(`[deploy] ${name} 路由 ${binding.path} 补齐失败：${route.output ?? ''}`)
                }
            }
        }
        results.push({
            name,
            status: deployStatus === 0 ? routeStatus : deployStatus,
            isFirstCreation,
            reused: alreadyExists || routeReused,
        })
    }

    console.log('\n===== 部署结果汇总 =====')
    for (const result of results) {
        const label = result.status !== 0
            ? `失败（exit ${result.status}）`
            : result.reused === true ? '已存在，复用' : '成功'
        console.log(`${result.status === 0 ? '✔' : '✖'} ${result.name}: ${label}`)
    }
    if (results.some((result) => result.status !== 0)) {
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
    console.log(`\n[deploy] 使用 CLI：${cliEntry}`)
    deployAll(functionNames, cliEntry)
}
