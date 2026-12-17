/**
 * PostgreSQL 迁移文件规范校验：按 <14位时间戳>_<name>.sql 扫描、解析与检查迁移目录。
 * 复用约定：纯函数供 cbf pg 命令与测试共用，不访问网络、不读取数据库凭据、不执行 SQL；
 * 版本号约定与 `tcb db pg migration` 一致（YYYYMMDDHHmmss），name 仅小写字母与下划线且字母开头。
 * 关键约束：版本必须是合法 UTC 时间戳且唯一；非 .sql 文件、非法文件名与空 SQL 计入问题，
 * 不做静默忽略；隐藏文件（如 .gitkeep）与子目录不参与扫描。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

/** 迁移文件名规范：14 位时间戳 + 下划线 + 小写字母/下划线名称 + .sql */
export const MIGRATION_FILE_PATTERN = /^(\d{14})_([a-z][a-z_]*)\.sql$/u

/**
 * 解析迁移文件名：不符合规范返回 null。
 * @param {string} fileName 文件名（不含目录）
 * @returns {{ version: string, name: string } | null}
 */
export function parseMigrationFileName(fileName) {
    const matched = MIGRATION_FILE_PATTERN.exec(fileName)
    if (matched === null) return null
    return { version: matched[1], name: matched[2] }
}

/**
 * 判断 14 位版本号是否为合法 UTC 时间戳（YYYYMMDDHHmmss）。
 * @param {string} version 14 位数字字符串
 * @returns {boolean}
 */
export function isValidMigrationVersion(version) {
    if (!/^\d{14}$/u.test(version)) return false
    const year = Number(version.slice(0, 4))
    const month = Number(version.slice(4, 6))
    const day = Number(version.slice(6, 8))
    const hour = Number(version.slice(8, 10))
    const minute = Number(version.slice(10, 12))
    const second = Number(version.slice(12, 14))
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
        return false
    }
    const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
    return date.getUTCFullYear() === year
        && date.getUTCMonth() === month - 1
        && date.getUTCDate() === day
        && date.getUTCHours() === hour
        && date.getUTCMinutes() === minute
        && date.getUTCSeconds() === second
}

/**
 * 扫描并校验迁移目录。
 * @param {string} migrationsDir 迁移目录绝对路径
 * @returns {{ migrations: Array<{ version: string, name: string, file: string, sizeBytes: number }>, problems: Array<{ file: string, message: string }> }}
 */
export function inspectMigrations(migrationsDir) {
    if (!existsSync(migrationsDir) || !statSync(migrationsDir).isDirectory()) {
        throw new Error(`迁移目录不存在：${migrationsDir}`)
    }
    const entries = readdirSync(migrationsDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort((left, right) => left.localeCompare(right))
    const migrations = []
    const problems = []
    const versionsSeen = new Map()
    for (const fileName of entries) {
        if (!fileName.toLowerCase().endsWith('.sql')) {
            problems.push({ file: fileName, message: '迁移目录只允许 .sql 文件' })
            continue
        }
        const parsed = parseMigrationFileName(fileName)
        if (parsed === null) {
            problems.push({
                file: fileName,
                message: '文件名必须为 <14位UTC时间戳>_<小写字母下划线名称>.sql（名称以字母开头，不含数字）',
            })
            continue
        }
        if (!isValidMigrationVersion(parsed.version)) {
            problems.push({ file: fileName, message: `版本号不是合法的 UTC 时间戳：${parsed.version}` })
            continue
        }
        let content
        try {
            content = readFileSync(path.join(migrationsDir, fileName), 'utf8').replace(/^\uFEFF/u, '')
        } catch (error) {
            problems.push({ file: fileName, message: `读取失败：${error instanceof Error ? error.message : String(error)}` })
            continue
        }
        if (content.trim().length === 0) {
            problems.push({ file: fileName, message: 'SQL 内容不能为空' })
            continue
        }
        const group = versionsSeen.get(parsed.version) ?? []
        group.push(fileName)
        versionsSeen.set(parsed.version, group)
        migrations.push({
            version: parsed.version,
            name: parsed.name,
            file: fileName,
            sizeBytes: Buffer.byteLength(content, 'utf8'),
        })
    }
    for (const [version, files] of versionsSeen) {
        if (files.length > 1) {
            problems.push({ file: files.join('、'), message: `版本号重复：${version}` })
        }
    }
    migrations.sort((left, right) => left.version.localeCompare(right.version))
    return { migrations, problems }
}
