/**
 * 云端清理执行器：预览、确认、逐项删除与任一项失败中止的通用流程。
 * 复用约定：列清单与删除函数由调用方注入，本模块只负责流程编排与 emit/log 输出；
 * 环境 ID 必须由外部注入，不提供硬编码默认值，错误统一为 CliError 稳定退出码。
 * 关键约束：必须显式传 --yes 才执行删除，--dry-run 永不删除；--json 下 stdout
 * 只输出一个结果对象，预览与删除明细只含键名和路径，不回显凭据。
 */
import { readFlag } from './args.mjs'
import { emit, log } from './context.mjs'
import { CliError, EXIT } from './errors.mjs'

/** 读取环境 ID：必须由外部注入，不提供硬编码默认值 */
function readEnvId(flags) {
    const flagValue = flags['env-id']
    const envId = (typeof flagValue === 'string' ? flagValue : process.env['CLOUDBASE_ENV_ID'] ?? '').trim()
    if (envId.length === 0) {
        throw new CliError('缺少环境 ID：请配置 CLOUDBASE_ENV_ID 或传 --env-id', EXIT.CONFIG, 'E_CONFIG')
    }
    return envId
}

/** 校验破坏性操作的确认标志：未传 --yes 只预览，--dry-run 永不删除 */
function confirmDestructive(ctx, flags) {
    return readFlag(flags, 'yes') && !ctx.dryRun
}

/**
 * 清理执行器：先列清单，确认后逐项删除，任一项失败即中止。
 * previewDetail 在预览时展开每个目标的附加信息（如函数关联的路由），remove 返回删除时的附加明细。
 */
export function createCleanup(kind, list, remove, previewDetail = () => []) {
    return {
        summary: `一次性删除云端全部${kind}（危险操作，需 --yes）`,
        async run(ctx, { flags }) {
            const envId = readEnvId(flags)
            const names = list(envId)
            const isConfirmed = confirmDestructive(ctx, flags)

            if (!isConfirmed) {
                log(ctx, `[cleanup ${kind}] 预览模式（传 --yes 才会真正删除）：`)
                for (const name of names) {
                    log(ctx, `  ${name}`)
                    for (const detail of previewDetail(envId, name)) log(ctx, `    → ${detail}`)
                }
                emit(ctx, {
                    command: `cleanup ${kind}`, ok: true, exitCode: EXIT.OK,
                    data: { envId, mode: 'preview', targets: names },
                })
                return EXIT.OK
            }

            const deleted = []
            for (const name of names) {
                const details = remove(envId, name)
                deleted.push({ name, ...(details.length > 0 ? { details } : {}) })
                log(ctx, `[cleanup ${kind}] 已删除 ${name}`)
                for (const detail of details) log(ctx, `  → 已删除 ${detail}`)
            }
            emit(ctx, {
                command: `cleanup ${kind}`, ok: true, exitCode: EXIT.OK,
                data: { envId, mode: 'deleted', targets: deleted },
            })
            return EXIT.OK
        },
    }
}
