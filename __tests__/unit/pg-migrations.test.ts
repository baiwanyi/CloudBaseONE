/**
 * PG 迁移文件校验单元测试：文件名解析、时间戳合法性、目录扫描与问题汇总。
 * 复用约定：在系统临时目录创建迁移文件驱动真实扫描，不读取项目 cloudbase/migrations、不访问数据库。
 * 关键约束：版本必须是合法 14 位 UTC 时间戳且唯一；名称仅小写字母/下划线且字母开头；
 * 非 .sql 文件与空 SQL 计入问题；隐藏文件与子目录忽略；结果按版本升序排列。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

type MigrationLib = {
    MIGRATION_FILE_PATTERN: RegExp
    parseMigrationFileName: (fileName: string) => { version: string; name: string } | null
    isValidMigrationVersion: (version: string) => boolean
    inspectMigrations: (dir: string) => {
        migrations: Array<{ version: string; name: string; file: string; sizeBytes: number }>
        problems: Array<{ file: string; message: string }>
    }
}

const require = createRequire(import.meta.url)
const migrationsLib = require('../../scripts/pg/lib/migrations.mjs') as MigrationLib

const tempDirs: string[] = []

/** 创建临时迁移目录 */
function createMigrationDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'cbf-pg-migrations-'))
    tempDirs.push(dir)
    return dir
}

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('parseMigrationFileName', () => {
    it('解析合法文件名', () => {
        expect(migrationsLib.parseMigrationFileName('20261217103000_init_schema.sql'))
            .toEqual({ version: '20261217103000', name: 'init_schema' })
    })

    it('拒绝缺少时间戳、含数字名称、大写名称与错误扩展名', () => {
        expect(migrationsLib.parseMigrationFileName('20261217_init.sql')).toBeNull()
        expect(migrationsLib.parseMigrationFileName('20261217103000_init_v2.sql')).toBeNull()
        expect(migrationsLib.parseMigrationFileName('20261217103000_Init.sql')).toBeNull()
        expect(migrationsLib.parseMigrationFileName('20261217103000__init.sql')).toBeNull()
        expect(migrationsLib.parseMigrationFileName('20261217103000_init.sql.bak')).toBeNull()
        expect(migrationsLib.parseMigrationFileName('20261217103000_init.txt')).toBeNull()
    })
})

describe('isValidMigrationVersion', () => {
    it('合法 UTC 时间戳通过（含闰年 2 月 29 日）', () => {
        expect(migrationsLib.isValidMigrationVersion('20261217103000')).toBe(true)
        expect(migrationsLib.isValidMigrationVersion('20240229120000')).toBe(true)
    })

    it('非法日期、月份、时分秒与长度被拒绝', () => {
        expect(migrationsLib.isValidMigrationVersion('20260229120000')).toBe(false)
        expect(migrationsLib.isValidMigrationVersion('20261301120000')).toBe(false)
        expect(migrationsLib.isValidMigrationVersion('20261217240000')).toBe(false)
        expect(migrationsLib.isValidMigrationVersion('20261217106000')).toBe(false)
        expect(migrationsLib.isValidMigrationVersion('20261217103060')).toBe(false)
        expect(migrationsLib.isValidMigrationVersion('2026121710300')).toBe(false)
        expect(migrationsLib.isValidMigrationVersion('2026121710300a')).toBe(false)
    })
})

describe('inspectMigrations', () => {
    it('按版本升序返回有效迁移，忽略隐藏文件与子目录', () => {
        const dir = createMigrationDir()
        mkdirSync(path.join(dir, 'nested'))
        writeFileSync(path.join(dir, 'nested', '20260101000000_nested.sql'), 'SELECT 1;')
        writeFileSync(path.join(dir, '.gitkeep'), '')
        writeFileSync(path.join(dir, '20261217103001_second.sql'), 'SELECT 2;')
        writeFileSync(path.join(dir, '20261217103000_first.sql'), '\uFEFFSELECT 1;\n')

        const result = migrationsLib.inspectMigrations(dir)

        expect(result.problems).toEqual([])
        expect(result.migrations).toEqual([
            { version: '20261217103000', name: 'first', file: '20261217103000_first.sql', sizeBytes: 10 },
            { version: '20261217103001', name: 'second', file: '20261217103001_second.sql', sizeBytes: 9 },
        ])
    })

    it('汇总非 sql、非法文件名、非法时间戳、空内容与重复版本问题', () => {
        const dir = createMigrationDir()
        writeFileSync(path.join(dir, 'README.md'), 'doc')
        writeFileSync(path.join(dir, '20261217103000_init_v2.sql'), 'SELECT 1;')
        writeFileSync(path.join(dir, '20261301120000_bad_time.sql'), 'SELECT 1;')
        writeFileSync(path.join(dir, '20261217103001_empty.sql'), '   \n')
        writeFileSync(path.join(dir, '20261217103002_dup_a.sql'), 'SELECT 1;')
        writeFileSync(path.join(dir, '20261217103002_dup_b.sql'), 'SELECT 2;')
        writeFileSync(path.join(dir, '20261217103003_ok.sql'), 'SELECT 3;')

        const result = migrationsLib.inspectMigrations(dir)
        const messages = result.problems.map((problem) => `${problem.file}：${problem.message}`)

        expect(messages.some((item) => item.includes('README.md：迁移目录只允许 .sql 文件'))).toBe(true)
        expect(messages.some((item) => item.includes('20261217103000_init_v2.sql：文件名必须为'))).toBe(true)
        expect(messages.some((item) => item.includes('20261301120000_bad_time.sql：版本号不是合法的 UTC 时间戳'))).toBe(true)
        expect(messages.some((item) => item.includes('20261217103001_empty.sql：SQL 内容不能为空'))).toBe(true)
        expect(messages.some((item) => item.includes('版本号重复：20261217103002'))).toBe(true)
        expect(result.migrations.map((migration) => migration.name)).toEqual(['dup_a', 'dup_b', 'ok'])
    })

    it('目录不存在时抛错', () => {
        const missing = path.join(tmpdir(), `cbf-pg-missing-${String(Date.now())}`)
        expect(() => migrationsLib.inspectMigrations(missing)).toThrow('迁移目录不存在')
    })
})
