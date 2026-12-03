/**
 * 流水线命令：build / verify / check / deploy，全部复用既有 scripts/ 实现。
 * 复用约定：本层只负责「顺序、退出码映射与结构化输出」，构建与部署细节仍由 scripts/ 承担。
 * 关键约束：build 必须先准备 .env 再打包；deploy 内部先构建，构建失败不得进入上传阶段；
 * 未实现的能力（如 deploy --dry-run）必须显式拒绝，不做静默忽略。
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { emit, log } from '../lib/context.mjs'
import { readFlag } from '../lib/args.mjs'
import { CliError, EXIT } from '../lib/errors.mjs'
import { runScript } from '../lib/exec.mjs'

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
    const moduleUrl = pathToFileURL(path.join(ctx.root, 'scripts', 'build', 'build-functions.mjs')).href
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

/** 构建 */
export const build = {
    summary: '准备 .env 并构建全部云函数产物',
    async run(ctx) {
        const result = await runBuild(ctx)
        emit(ctx, { command: 'build', ok: true, exitCode: EXIT.OK, data: result })
        log(ctx, '构建完成')
        return EXIT.OK
    },
}

/** 产物自检 */
export const verify = {
    summary: '校验产物结构、依赖与可加载性',
    run(ctx, { flags }) {
        const argv = []
        if (readFlag(flags, 'allow-empty-env-id')) {
            argv.push('--allow-empty-env-id')
        }
        const result = runScript(ctx, 'scripts/build/verify-bundle.mjs', argv)
        const ok = result.status === EXIT.OK
        emit(ctx, {
            command: 'verify',
            ok,
            exitCode: result.status,
            stdout: result.stdout,
            stderr: result.stderr,
        })
        if (!ok) {
            throw new CliError('产物自检未通过', EXIT.BUILD, 'E_BUILD')
        }
        log(ctx, '产物自检通过')
        return EXIT.OK
    },
}

/** 规范门禁 */
export const check = {
    summary: '规范门禁：目录、配置收口、包络、边界与模板',
    run(ctx) {
        const result = runScript(ctx, 'scripts/gate/check-standards.mjs')
        const ok = result.status === EXIT.OK
        emit(ctx, { command: 'check', ok, exitCode: result.status, stdout: result.stdout, stderr: result.stderr })
        if (!ok) {
            throw new CliError('规范门禁未通过', EXIT.CHECK, 'E_CHECK')
        }
        log(ctx, '规范门禁通过')
        return EXIT.OK
    },
}

/** 部署：先构建，再逐函数上传 */
export const deploy = {
    summary: '构建后逐函数部署（需先 tcb login）',
    async run(ctx) {
        await runBuild(ctx)
        // --dry-run 透传给部署脚本：只打印命令、不做云端查询与上传，因此无需登录
        const result = runScript(ctx, 'scripts/deploy/deploy-functions.mjs', ctx.dryRun ? ['--dry-run'] : [])
        const ok = result.status === EXIT.OK
        emit(ctx, { command: 'deploy', ok, exitCode: result.status, stdout: result.stdout, stderr: result.stderr })
        if (!ok) {
            throw new CliError('部署失败：请查看上方输出', EXIT.FAILURE, 'E_DEPLOY')
        }
        log(ctx, ctx.dryRun ? '部署预演完成（未上传任何文件）' : '部署完成')
        return EXIT.OK
    },
}
