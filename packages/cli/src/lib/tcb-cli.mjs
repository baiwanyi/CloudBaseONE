/**
 * tcb CLI 调用层：定位 CLI、数组传参执行、解析 stdout JSON 与提取云端错误。
 * 复用约定：所有云端命令共用本模块，错误统一为 CliError 的稳定退出码，数组传参不经 shell。
 * 关键约束：优先使用 CBF_TCB_CLI，未配置时按 npm 全局根目录解析；tcb 把诊断写进 stdout 的
 * error 字段，必须优先于 stderr 提取，单条错误截断至 200 字符，避免回显完整凭据或超长日志。
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { CliError, EXIT } from './errors.mjs'

/**
 * @typedef {{ status: number | null, stdout: string, stderr: string }} TcbResult
 */

/** 定位 tcb CLI：优先显式配置，其次按全局 npm 根目录解析，不依赖平台专有路径 */
export function resolveTcbCli() {
    const configured = process.env['CBF_TCB_CLI']
    if (configured !== undefined && configured.length > 0) return configured
    const npmRoot = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['root', '-g'], {
        encoding: 'utf8',
    })
    if (npmRoot.status !== 0 || npmRoot.stdout === null) {
        throw new CliError('无法定位 tcb CLI，请设置 CBF_TCB_CLI', EXIT.CLOUD, 'E_CLOUD')
    }
    return path.join(npmRoot.stdout.trim(), '@cloudbase', 'cli', 'bin', 'tcb')
}

/** 调用 tcb：数组传参避免 shell 转义，stdout/stderr 均捕获 */
export function runTcb(envId, args) {
    const tcbCli = resolveTcbCli()
    const result = spawnSync(process.execPath, [tcbCli, ...args, '-e', envId], {
        cwd: process.cwd(),
        encoding: 'utf8',
    })
    if (result.error !== undefined) {
        throw new CliError(`tcb 调用失败：${result.error.message}`, EXIT.FAILURE, 'E_EXEC')
    }
    return result
}

/**
 * 解析 tcb 的 JSON 输出：CLI 成功时 stdout 是单个 JSON 对象。
 * @param {TcbResult} result tcb 调用结果
 * @param {string} action 动作名，用于错误文案
 */
export function readTcbJson(result, action) {
    let payload
    try {
        payload = JSON.parse(result.stdout)
    } catch {
        payload = null
    }
    // tcb 把诊断写进 stdout 的 error 字段，需优先提取，避免空错误文案
    if (result.status !== 0 || payload?.error !== undefined) {
        const detail = payload?.error?.message ?? result.stderr.trim()
        throw new CliError(`${action} 失败：${detail.slice(0, 200)}`, EXIT.FAILURE, 'E_CLOUD')
    }
    return payload
}

/**
 * 提取 tcb 失败原因：优先 JSON error.message，其次 stderr。
 * @param {TcbResult} result tcb 调用结果
 * @returns {string}
 */
export function readCloudError(result) {
    try {
        const payload = JSON.parse(result.stdout)
        if (typeof payload?.error?.message === 'string') return payload.error.message.slice(0, 200)
    } catch {
        // 非 JSON 输出时回退到 stderr
    }
    return result.stderr.trim().slice(0, 200)
}
