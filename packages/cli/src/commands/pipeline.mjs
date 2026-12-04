/**
 * 流水线命令：build / verify / check / deploy，全部复用既有 scripts/ 实现。
 * 复用约定：本层只负责「顺序、退出码映射与结构化输出」，构建与部署细节仍由 scripts/ 承担。
 * 关键约束：build 必须先准备 .env 再打包；deploy 内部先构建，构建失败不得进入上传阶段；
 * deploy 的 --only 透传给部署脚本以支持分批上线；未实现的能力必须显式拒绝，不做静默忽略。
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { emit, log, packageRoot } from '../lib/context.mjs'
import { readFlag, readValue } from '../lib/args.mjs'
import { CliError, EXIT } from '../lib/errors.mjs'
import { runScript } from '../lib/exec.mjs'
import { compareSizes, readBaseline, renderReport, writeBaseline } from '../lib/size-report.mjs'

/**
 * 执行构建：环境准备仍走脚本，构建主体直接调用导出的 `buildAll`（少一层进程，
 * 且 `--json` 下由 `silent` 把进度转到 stderr，保证 stdout 只有一个结果对象）。
 */
async function runBuild(ctx) {
    const prepare = runScript(ctx, 'scripts/build/prepare-env.mjs')
    if (prepare.status !== EXIT.OK) {
        throw new CliError(
            '环境准备失败：请检查 .env 必填项（如 CLOUDBASE_ENV_ID）',
            EXIT.CONFIG,
            'E_CONFIG',
        )
    }
    const moduleUrl = pathToFileURL(path.join(packageRoot, 'scripts', 'build', 'build-functions.mjs')).href
    const { buildAll } = await import(moduleUrl)
    try {
        return await buildAll({ silent: ctx.json })
    } catch (error) {
        throw new CliError(
            `构建失败：${error instanceof Error ? error.message : String(error)}`,
            EXIT.BUILD,
            'E_BUILD',
        )
    }
}

/** 构建：可选输出体积报告并与基线对比 */
export const build = {
    summary: '准备 .env 并构建全部云函数产物（--report 对比体积基线）',
    async run(ctx, { flags }) {
        // 预算门禁依赖体积报告：未开 --report 时静默失效会让 CI 误判为通过
        if (readFlag(flags, 'fail-on-budget') && !readFlag(flags, 'report')) {
            throw new CliError('--fail-on-budget 必须与 --report 同时使用', EXIT.USAGE, 'E_USAGE')
        }
        const result = await runBuild(ctx)

        // 先读旧基线并判定预算，再写新基线：更新基线不能让本次门禁失去参照物
        const baseline = readBaseline(ctx.root)
        const rows = readFlag(flags, 'report') ? compareSizes(result.functions, baseline) : []
        if (readFlag(flags, 'report')) {
            for (const line of renderReport(rows, baseline !== null)) {
                log(ctx, line)
            }
        }
        if (readFlag(flags, 'fail-on-budget') && rows.some((row) => row.status === 'fail')) {
            throw new CliError(
                '产物体积超出预算（>130% 基线）',
                EXIT.BUILD,
                'E_BUILD',
                { functions: rows },
            )
        }
        if (readFlag(flags, 'update-baseline')) {
            writeBaseline(ctx.root, result.functions)
            log(ctx, '[sizes] 体积基线已更新：baseline.json')
        }

        emit(ctx, { command: 'build', ok: true, exitCode: EXIT.OK, data: result })
        log(ctx, '构建完成')
        return EXIT.OK
    },
}

/** JSON 模式下用于吞掉人类可读输出 */
const silentLog = () => undefined

/** 产物自检：内联调用 verifyBundles，明细随 --json 进入 data */
export const verify = {
    summary: '校验产物结构、依赖与可加载性',
    async run(ctx, { flags }) {
        const moduleUrl = pathToFileURL(path.join(packageRoot, 'scripts', 'build', 'verify-bundle.mjs')).href
        const { verifyBundles } = await import(moduleUrl)
        const result = verifyBundles({
            allowEmptyEnvId: readFlag(flags, 'allow-empty-env-id'),
            log: ctx.json ? silentLog : (line) => process.stdout.write(`${line}\n`),
        })
        if (!result.passed) {
            throw new CliError(
                `产物自检未通过：失败 ${String(result.failed)} 项`,
                EXIT.BUILD,
                'E_BUILD',
                result,
            )
        }
        emit(ctx, { command: 'verify', ok: true, exitCode: EXIT.OK, data: result })
        log(ctx, '产物自检通过')
        return EXIT.OK
    },
}

/** 规范门禁：内联调用 runStandards，逐条结果随 --json 进入 data */
export const check = {
    summary: '规范门禁：目录、配置收口、包络、边界与模板',
    async run(ctx) {
        const moduleUrl = pathToFileURL(path.join(packageRoot, 'scripts', 'gate', 'check-standards.mjs')).href
        const { runStandards } = await import(moduleUrl)
        const result = runStandards({
            log: ctx.json ? silentLog : (line) => process.stdout.write(`${line}\n`),
        })
        if (!result.passed) {
            throw new CliError(
                `规范门禁未通过：问题 ${String(result.failed)} 处`,
                EXIT.CHECK,
                'E_CHECK',
                result,
            )
        }
        emit(ctx, { command: 'check', ok: true, exitCode: EXIT.OK, data: result })
        log(ctx, '规范门禁通过')
        return EXIT.OK
    },
}

/** 部署：先构建，再逐函数上传；--only 只部署指定函数（逗号分隔），用于分批上线 */
export const deploy = {
    summary: '构建后逐函数部署（需先 tcb login）',
    async run(ctx, { flags }) {
        const only = readValue(flags, 'only')
        // dry-run 只预演部署命令：不执行构建，避免改写 .env 与 dist/ 产物
        if (!ctx.dryRun) {
            await runBuild(ctx)
        }
        // --dry-run 透传给部署脚本：只打印命令、不做云端查询与上传，因此无需登录
        const result = runScript(ctx, 'scripts/deploy/deploy-functions.mjs', [
            ...(ctx.dryRun ? ['--dry-run'] : []),
            ...(only === null ? [] : ['--only', only]),
        ])
        if (result.status !== EXIT.OK) {
            throw new CliError('部署失败：请查看上方输出', EXIT.FAILURE, 'E_DEPLOY', {
                stdout: result.stdout,
                stderr: result.stderr,
            })
        }
        emit(ctx, {
            command: 'deploy',
            ok: true,
            exitCode: EXIT.OK,
            data: { stdout: result.stdout, stderr: result.stderr },
        })
        log(ctx, ctx.dryRun ? '部署预演完成（未上传任何文件）' : '部署完成')
        return EXIT.OK
    },
}
