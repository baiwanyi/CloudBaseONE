/**
 * 子进程执行封装：把既有 scripts/ 能力以统一方式接入 CLI，退出码与输出模式由上下文决定。
 * 复用约定：命令只描述要执行的脚本与参数，进程创建、输出转发与错误归一收敛在本模块。
 * 关键约束：JSON 模式必须捕获 stdout/stderr 而不直接写屏，否则会破坏结构化契约；
 * 脚本自身失败不得被吞掉，调用方据返回码映射为带语义的退出码。
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { packageRoot } from './context.mjs'
import { CliError, EXIT } from './errors.mjs'

/** 子进程超时与输出上限：防止脚本挂死或日志撑爆内存 */
const TIMEOUT_MS = 120_000
const MAX_BUFFER = 16 * 1024 * 1024

/**
 * 执行项目内的 Node 脚本。
 * @param {{ root: string, json: boolean }} ctx CLI 上下文
 * @param {string} relativeScript 相对项目根的脚本路径
 * @param {readonly string[]} argv 传给脚本的参数
 * @returns {{ status: number, stdout: string, stderr: string }}
 */
export function runScript(ctx, relativeScript, argv = []) {
    const scriptPath = path.join(packageRoot, relativeScript)
    const result = spawnSync(process.execPath, [scriptPath, ...argv], {
        cwd: ctx.root,
        encoding: 'utf8',
        stdio: ctx.json ? 'pipe' : 'inherit',
        timeout: TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
    })
    if (result.error !== undefined) {
        if (result.error.code === 'ETIMEDOUT') {
            throw new CliError(`执行 ${relativeScript} 超时（${String(TIMEOUT_MS)}ms）`, EXIT.NETWORK, 'E_TIMEOUT')
        }
        if (result.error.code === 'ENOBUFS') {
            throw new CliError(`执行 ${relativeScript} 输出超过 ${String(MAX_BUFFER)} 字节上限`, EXIT.FAILURE, 'E_OUTPUT')
        }
        throw new CliError(`无法执行 ${relativeScript}：${result.error.message}`, EXIT.FAILURE, 'E_EXEC')
    }
    return {
        status: result.status ?? EXIT.FAILURE,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
    }
}
