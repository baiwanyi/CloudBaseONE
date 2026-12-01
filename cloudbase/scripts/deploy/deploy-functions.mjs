/**
 * 云函数部署脚本：自检通过后逐个进入 dist/<fn>/ 执行 fn deploy --dir . --force。
 * 复用约定：prepare-env 与 build 之后调用；包自检复用 verify-bundle.mjs 的同一套判据；
 * CLI 用 require.resolve('@cloudbase/cli') 定位，规避 Windows npx shim。
 * 关键约束：显式传 --install-dependency false（Node 22+ 云端安装会被忽略，依赖必须随包上传）；
 * 自检不通过时不上传任何函数；函数部署成功后用 tcb deploy --only gateway 收敛根配置声明的路由；
 * 任一环节失败即以非零码退出，汇总结果不掩盖部分失败。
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

/** 声明式部署网关路由：仅当根配置声明了 gateway.routes 时执行，避免收敛掉 Web 函数自建的路由 */
function deployGateway(cliEntry) {
    let config
    try {
        config = JSON.parse(readFileSync(path.join(projectRoot, 'cloudbaserc.json'), 'utf8'))
    } catch {
        return 1
    }
    const routes = config?.gateway?.routes
    if (!Array.isArray(routes) || routes.length === 0) return 0
    const result = spawnSync(process.execPath, [cliEntry, 'deploy', '--only', 'gateway', '--json'], {
        cwd: projectRoot,
        encoding: 'utf8',
        env: { ...process.env },
    })
    process.stdout.write(result.stdout ?? '')
    process.stderr.write(result.stderr ?? '')
    return result.status ?? 1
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
 * 统一云函数（Event）的 HTTP 路由由根配置的 gateway.routes 声明式部署，不走 routes add。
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
        results.push({
            name,
            status: result.status === 0 || alreadyExists ? 0 : result.status ?? 1,
            isFirstCreation,
            reused: alreadyExists,
        })
    }

    const gatewayStatus = results.every((result) => result.status === 0) ? deployGateway(cliEntry) : 0

    console.log('\n===== 部署结果汇总 =====')
    for (const result of results) {
        const label = result.status !== 0
            ? `失败（exit ${result.status}）`
            : result.reused === true ? '已存在，复用' : '成功'
        console.log(`${result.status === 0 ? '✔' : '✖'} ${result.name}: ${label}`)
    }
    console.log(`${gatewayStatus === 0 ? '✔' : '✖'} 网关路由: ${gatewayStatus === 0 ? '已收敛' : `失败（exit ${gatewayStatus}）`}`)
    if (results.some((result) => result.status !== 0) || gatewayStatus !== 0) {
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
