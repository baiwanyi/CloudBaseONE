/**
 * CLI 错误与退出码：把失败原因固化为稳定的退出码契约，供脚本与 CI 判定。
 * 复用约定：命令只抛 CliError，由入口统一转成 stderr 提示与退出码，不各自 process.exit。
 * 关键约束：退出码数值即对外契约（见 docs/framework-refactor-plan.md §12.7），不得随意调整。
 */

/** 退出码表：与方案文档保持一致 */
export const EXIT = {
    OK: 0,
    FAILURE: 1,
    USAGE: 2,
    CONFIG: 3,
    CHECK: 4,
    BUILD: 5,
    AUTH: 6,
    NETWORK: 7,
}

/** 命令错误：携带稳定错误码与退出码 */
export class CliError extends Error {
    /**
     * @param {string} message 面向开发者的中文说明
     * @param {number} exitCode 进程退出码
     * @param {string} code 稳定错误码（E_ 前缀）
     * @param {unknown} [details] 结构化明细（如逐条检查结果），由入口统一并入结果对象
     */
    constructor(message, exitCode = EXIT.USAGE, code = 'E_USAGE', details = undefined) {
        super(message)
        this.name = 'CliError'
        this.exitCode = exitCode
        this.code = code
        this.details = details
    }
}
