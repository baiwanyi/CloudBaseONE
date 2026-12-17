/**
 * CLI 冒烟测试：版本输出、帮助、未知命令退出码与 JSON 契约。
 * 关键约束：只验证进程边界（退出码 / stdout / stderr），不触发真实构建与部署；
 * env list 的 JSON 只允许出现键名与是否填写，不得携带取值。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const CLI = fileURLToPath(new URL('../../packages/cli/src/index.mjs', import.meta.url))

/** 以子进程方式运行 CLI，返回退出码与输出 */
function runCli(argv: readonly string[]): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8' })
    return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

describe('cbf 命令入口', () => {
    it('--version 输出版本号并以 0 退出', () => {
        const result = runCli(['--version'])
        expect(result.status).toBe(0)
        expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/u)
    })

    it('--help 输出命令清单', () => {
        const result = runCli(['--help'])
        expect(result.status).toBe(0)
        expect(result.stdout).toContain('cbf <命令>')
        expect(result.stdout).toContain('function list')
    })

    it('布尔全局选项置于命令前不吞掉命令名', () => {
        const result = runCli(['--json', 'function', 'list'])
        expect(result.status).toBe(0)
        const payload: unknown = JSON.parse(result.stdout)
        expect(payload).toMatchObject({ command: 'function list', ok: true, exitCode: 0 })
    })

    it('未知命令以 2 退出并输出 E_USAGE', () => {
        const result = runCli(['nope'])
        expect(result.status).toBe(2)
        expect(result.stderr).toContain('E_USAGE')
    })

    it('function list --json 返回结构化清单', () => {
        const result = runCli(['function', 'list', '--json'])
        expect(result.status).toBe(0)
        const payload: unknown = JSON.parse(result.stdout)
        expect(payload).toMatchObject({ command: 'function list', ok: true, exitCode: 0 })
        expect(Array.isArray((payload as { data: unknown[] }).data)).toBe(true)
    })

    it('env list --json 只输出键名与是否填写', () => {
        const result = runCli(['env', 'list', '--json'])
        if (result.status !== 0) {
            // .env 缺失属环境前置条件，不视为失败
            expect(result.stderr).toContain('E_CONFIG')
            return
        }
        const payload = JSON.parse(result.stdout) as { data: Array<Record<string, unknown>> }
        for (const entry of payload.data) {
            expect(Object.keys(entry).sort()).toEqual(['hasValue', 'name'])
        }
    })

    it('--help 列出 dev 与 invoke', () => {
        const result = runCli(['--help'])
        expect(result.status).toBe(0)
        expect(result.stdout).toContain('dev [--only')
        expect(result.stdout).toContain('invoke <fn>')
    })

    it('--help 列出 types 命令', () => {
        const result = runCli(['--help'])
        expect(result.status).toBe(0)
        expect(result.stdout).toContain('生成端点契约')
    })

    it('命令级 --help 只打印用法，不执行命令', () => {
        const result = runCli(['build', '--help'])
        expect(result.status).toBe(0)
        expect(result.stdout).toContain('用法：cbf build')
        expect(result.stdout).not.toContain('[build]')
    })

    it('invoke 缺少 --event 时以 2 退出', () => {
        const result = runCli(['invoke', 'health'])
        expect(result.status).toBe(2)
        expect(result.stderr).toContain('E_USAGE')
    })

    it('ai --help 打印预检用法且不执行预检', () => {
        const result = runCli(['ai', '--help'])
        expect(result.status).toBe(0)
        expect(result.stdout).toContain('用法：cbf ai check')
        expect(result.stdout).toContain('AI 模型可用性预检')
    })

    it('ai 不支持的子命令以 2 退出', () => {
        const result = runCli(['ai', 'list'])
        expect(result.status).toBe(2)
        expect(result.stderr).toContain('E_USAGE')
    })

    it('ai check 在无 .env 的目录下以配置错误退出', async () => {
        const { mkdtempSync, rmSync } = await import('node:fs')
        const { tmpdir } = await import('node:os')
        const path = await import('node:path')
        const emptyDir = mkdtempSync(path.join(tmpdir(), 'cbf-ai-check-'))
        try {
            const result = spawnSync(process.execPath, [CLI, 'ai', 'check'], { cwd: emptyDir, encoding: 'utf8' })
            expect(result.status).toBe(3)
            expect(result.stderr).toContain('E_CONFIG')
        } finally {
            rmSync(emptyDir, { recursive: true, force: true })
        }
    })

    it('pg --help 打印迁移校验用法', () => {
        const result = runCli(['pg', '--help'])
        expect(result.status).toBe(0)
        expect(result.stdout).toContain('用法：cbf pg <list|check> [--dir <path>]')
        expect(result.stdout).toContain('PostgreSQL 迁移目录校验')
    })

    it('pg 不支持的子命令以 2 退出', () => {
        const result = runCli(['pg', 'up'])
        expect(result.status).toBe(2)
        expect(result.stderr).toContain('E_USAGE')
    })

    it('pg check 拒绝越界目录与不存在的目录', () => {
        const outside = runCli(['pg', 'check', '--dir', '../outside'])
        expect(outside.status).toBe(2)
        expect(outside.stderr).toContain('E_USAGE')

        const missing = runCli(['pg', 'check', '--dir', '__missing_migrations_dir__'])
        expect(missing.status).toBe(3)
        expect(missing.stderr).toContain('E_CONFIG')
    })

    it('pg check 校验合法迁移目录并以 JSON 输出清单', () => {
        const projectDir = mkdtempSync(path.join(tmpdir(), 'cbf-pg-project-'))
        const env = { ...process.env }
        delete env['CBF_ROOT']
        try {
            mkdirSync(path.join(projectDir, 'cloudbase', 'migrations'), { recursive: true })
            writeFileSync(
                path.join(projectDir, 'cloudbase', 'migrations', '20261217103000_init_schema.sql'),
                'CREATE TABLE t (id INT);\n',
            )
            const result = spawnSync(process.execPath, [CLI, 'pg', 'check', '--json'], {
                cwd: projectDir,
                encoding: 'utf8',
                env,
            })
            expect(result.status).toBe(0)
            const payload = JSON.parse(result.stdout) as {
                command: string
                ok: boolean
                exitCode: number
                data: { dir: string; migrations: Array<Record<string, unknown>>; problems: unknown[] }
            }
            expect(payload).toMatchObject({ command: 'pg check', ok: true, exitCode: 0 })
            expect(payload.data.dir).toBe('cloudbase/migrations')
            expect(payload.data.migrations).toEqual([
                expect.objectContaining({ version: '20261217103000', name: 'init_schema' }),
            ])
            expect(payload.data.problems).toEqual([])
        } finally {
            rmSync(projectDir, { recursive: true, force: true })
        }
    })

    it('根目录存在 cloudbase/.env 的旧布局仍以 cloudbase/ 为工程根', () => {
        const projectDir = mkdtempSync(path.join(tmpdir(), 'cbf-legacy-root-'))
        const env = { ...process.env }
        delete env['CBF_ROOT']
        try {
            mkdirSync(path.join(projectDir, 'cloudbase'), { recursive: true })
            writeFileSync(path.join(projectDir, 'cloudbase', '.env'), 'CLOUDBASE_ENV_ID=legacy-env\n')
            const result = spawnSync(process.execPath, [CLI, 'env', 'list', '--json'], {
                cwd: projectDir,
                encoding: 'utf8',
                env,
            })
            expect(result.status).toBe(0)
            const payload = JSON.parse(result.stdout) as { data: Array<{ name: string; hasValue: boolean }> }
            expect(payload.data).toEqual([{ name: 'CLOUDBASE_ENV_ID', hasValue: true }])
        } finally {
            rmSync(projectDir, { recursive: true, force: true })
        }
    })

    it('pg check 发现非法迁移时以 4 退出并携带问题明细', () => {
        const projectDir = mkdtempSync(path.join(tmpdir(), 'cbf-pg-bad-'))
        const env = { ...process.env }
        delete env['CBF_ROOT']
        try {
            mkdirSync(path.join(projectDir, 'cloudbase', 'migrations'), { recursive: true })
            writeFileSync(path.join(projectDir, 'cloudbase', 'migrations', '2026_bad.sql'), 'SELECT 1;')
            const result = spawnSync(process.execPath, [CLI, 'pg', 'check', '--json'], {
                cwd: projectDir,
                encoding: 'utf8',
                env,
            })
            expect(result.status).toBe(4)
            expect(result.stderr).toContain('E_PG_MIGRATION_INVALID')
            const payload = JSON.parse(result.stdout) as {
                ok: boolean
                error: { code: string }
                data: { problems: Array<{ file: string }> }
            }
            expect(payload.ok).toBe(false)
            expect(payload.error.code).toBe('E_PG_MIGRATION_INVALID')
            expect(payload.data.problems[0]?.file).toBe('2026_bad.sql')
        } finally {
            rmSync(projectDir, { recursive: true, force: true })
        }
    })
})
