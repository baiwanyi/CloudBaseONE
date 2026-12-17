/**
 * PostgreSQL 迁移辅助命令：pg list / pg check，校验本地版本化迁移目录。
 * 复用约定：解析与校验复用 scripts/pg/lib/migrations.mjs；远端执行仍由官方 tcb CLI / MCP 承担
 * （tcb db pg migration / managePgDatabase），本命令不代执行云端变更。
 * 关键约束：目录必须位于项目根内（--dir 不得越界）；默认 cloudbase/migrations（与官方 CLI / MCP
 * 自动写入路径一致）；迁移文件须为 <14位UTC时间戳>_<小写字母下划线名称>.sql 且版本唯一、SQL 非空；
 * check 发现问题以门禁失败退出码 4 结束并携带逐条问题。
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readValue } from '../lib/args.mjs'
import { emit, log, packageRoot } from '../lib/context.mjs'
import { CliError, EXIT } from '../lib/errors.mjs'

/** 默认迁移目录（相对项目根，与官方 tcb CLI / MCP 写入路径一致） */
const DEFAULT_MIGRATIONS_DIR = 'cloudbase/migrations'

/** 解析迁移目录：必须位于项目根内且不能是项目根自身 */
function resolveMigrationsDir(root, dirValue) {
    const dir = dirValue ?? DEFAULT_MIGRATIONS_DIR
    if (path.isAbsolute(dir)) {
        throw new CliError('--dir 必须是项目根内的相对路径', EXIT.USAGE, 'E_USAGE')
    }
    const target = path.resolve(root, dir)
    const relative = path.relative(root, target)
    if (relative.length === 0 || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new CliError('迁移目录必须位于项目根内', EXIT.USAGE, 'E_USAGE')
    }
    return target
}

/** 加载迁移校验模块 */
async function loadMigrationLib() {
    return import(pathToFileURL(path.join(packageRoot, 'scripts', 'pg', 'lib', 'migrations.mjs')).href)
}

/** PostgreSQL 迁移辅助命令 */
export const pgCommand = {
    summary: 'PostgreSQL 迁移目录校验（pg list / pg check）',
    async run(ctx, { positionals, flags }) {
        const action = positionals[0]
        if (action !== 'list' && action !== 'check') {
            throw new CliError(
                `不支持的 pg 子命令：${action ?? '（空）'}（仅支持 list / check）`,
                EXIT.USAGE,
                'E_USAGE',
            )
        }
        const migrationsDir = resolveMigrationsDir(ctx.root, readValue(flags, 'dir'))
        const relativeDir = path.relative(ctx.root, migrationsDir).split(path.sep).join('/')
        const { inspectMigrations } = await loadMigrationLib()
        let result
        try {
            result = inspectMigrations(migrationsDir)
        } catch (error) {
            throw new CliError(
                error instanceof Error ? error.message : String(error),
                EXIT.CONFIG,
                'E_CONFIG',
            )
        }
        const { migrations, problems } = result
        for (const problem of problems) {
            log(ctx, `✖ ${problem.file}：${problem.message}`)
        }
        log(ctx, `迁移目录：${relativeDir}（有效 ${String(migrations.length)} 个，问题 ${String(problems.length)} 处）`)
        for (const migration of migrations) {
            log(ctx, `  ${migration.version}  ${migration.name.padEnd(24)}  ${migration.file}`)
        }
        if (action === 'check' && problems.length > 0) {
            throw new CliError(
                `迁移校验未通过：问题 ${String(problems.length)} 处`,
                EXIT.CHECK,
                'E_PG_MIGRATION_INVALID',
                { dir: relativeDir, migrations, problems },
            )
        }
        emit(ctx, {
            command: `pg ${action}`,
            ok: true,
            exitCode: EXIT.OK,
            data: { dir: relativeDir, migrations, problems },
        })
        return EXIT.OK
    },
}
