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
        const result = spawnSync(process.execPath, args, { cwd, stdio: 'inherit', env: { ...process.env } })
        results.push({ name, status: result.status ?? 1, isFirstCreation })
    }

    console.log('\n===== 部署结果汇总 =====')
    for (const result of results) {
        console.log(`${result.status === 0 ? '✔' : '✖'} ${result.name}: ${result.status === 0 ? '成功' : `失败（exit ${result.status}）`}`)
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
