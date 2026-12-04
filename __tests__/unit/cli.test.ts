/**
 * CLI 冒烟测试：版本输出、帮助、未知命令退出码与 JSON 契约。
 * 关键约束：只验证进程边界（退出码 / stdout / stderr），不触发真实构建与部署；
 * env list 的 JSON 只允许出现键名与是否填写，不得携带取值。
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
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

    it('cleanup 未知子命令以 E_USAGE 拒绝', () => {
        const result = runCli(['cleanup', 'everything'])
        expect(result.status).toBe(2)
        expect(result.stderr).toContain('E_USAGE')
    })

    it('--help 列出 cleanup 命令', () => {
        const result = runCli(['--help'])
        expect(result.status).toBe(0)
        expect(result.stdout).toContain('cleanup functions --yes')
        expect(result.stdout).toContain('cleanup collections --yes')
    })

    it('cleanup 按 UpstreamResourceName 精确匹配关联路由', async () => {
        const require = createRequire(import.meta.url)
        const { routesForFunction } = require('../../packages/cli/src/commands/cleanup.mjs') as {
            routesForFunction: (payload: unknown, name: string) => Array<{ domain: string; path: string }>
        }
        const payload = {
            data: {
                Domains: [{
                    Domain: '*',
                    Routes: [
                        { Path: '/cloudbase', UpstreamResourceName: 'cloudbase' },
                        { Path: '/health', UpstreamResourceName: 'health' },
                    ],
                }],
            },
        }
        expect(routesForFunction(payload, 'cloudbase')).toEqual([{ domain: '*', path: '/cloudbase' }])
        expect(routesForFunction(payload, 'missing')).toEqual([])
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
})
