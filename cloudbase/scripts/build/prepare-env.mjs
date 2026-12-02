/**
 * 环境准备脚本：首次运行时从 .env.example 创建 .env，空的主密钥自动生成，
 * 并从 VSCode 用户/工作区设置读取 zhai.cloudbase.envId 填充环境 ID。
 * 复用约定：只依赖 Node 内置模块，与 build-functions.mjs 同置于 scripts/；逐行改写 .env 保留注释与已有值。
 * 关键约束：仅在变量为空时写入，绝不覆盖已有配置；模板新增的键会补进旧 .env（否则构建期会残留
 * {{env.*}} 模板并被部署到云端）；密钥只进被 gitignore 的 .env，日志只提示「已生成」不输出取值；
 * VSCode 设置为 JSONC，用正则提取避免注释与尾逗号解析失败。
 */
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnvValue } from './lib/env-config.mjs'

const scriptsDir = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(scriptsDir, '../..')
const envPath = path.join(projectRoot, '.env')
const templatePath = path.join(projectRoot, '.env.example')
const masterKeyLength = 32

/** 从 VSCode 设置读取 envId：工作区优先，用户级兜底；返回首个非空值 */
function readEnvIdFromSettings() {
    const userSettings = process.env['APPDATA']
        ? path.join(process.env['APPDATA'], 'Code', 'User', 'settings.json')
        : path.join(process.env['HOME'] ?? '', '.config', 'Code', 'User', 'settings.json')
    const candidates = [path.join(projectRoot, '.vscode', 'settings.json'), userSettings]
    for (const candidate of candidates) {
        if (!existsSync(candidate)) {
            continue
        }
        const content = readFileSync(candidate, 'utf8')
        const matched = content.match(/"zhai\.cloudbase\.envId"\s*:\s*"([^"]+)"/u)
        if (matched?.[1] !== undefined && matched[1].trim() !== '') {
            return matched[1].trim()
        }
    }
    return null
}

/** 转义正则表达式特殊字符，用于按 key 精确匹配 .env 行 */
function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** 查找 key 所在行索引；未找到返回 -1 */
function findKeyLine(lines, key) {
    const pattern = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=`, 'u')
    return lines.findIndex((line) => pattern.test(line))
}

/** 读取 key 的值：复用 env-config 的解析口径；未设置、空串或纯注释返回 null */
function readEnvValue(lines, key) {
    const index = findKeyLine(lines, key)
    if (index < 0) {
        return null
    }
    const line = lines[index]
    const value = parseEnvValue(line.slice(line.indexOf('=') + 1))
    return value === '' ? null : value
}

/**
 * 以模板为准补齐缺失键：只追加模板中存在而 .env 中没有的键，取值用模板默认值。
 * 旧版 .env 不会自动获得新键，若不补齐，构建期会残留 {{env.*}} 模板并被静默写入云端配置。
 */
function appendMissingKeys(lines, templateLines) {
    const added = []
    for (const templateLine of templateLines) {
        const matched = /^([A-Z][A-Z0-9_]*)=(.*)$/u.exec(templateLine.trim())
        if (matched === null) {
            continue
        }
        const key = matched[1]
        if (findKeyLine(lines, key) < 0) {
            lines.push(`${key}=${matched[2]}`)
            added.push(key)
        }
    }
    return added
}

/** 找出 .env 中已不在模板里的键：只提示不删除，避免误删仍在使用的自定义配置 */
function findObsoleteKeys(lines, templateLines) {
    const templateKeys = new Set()
    for (const templateLine of templateLines) {
        const matched = /^([A-Z][A-Z0-9_]*)=(.*)$/u.exec(templateLine.trim())
        if (matched !== null) {
            templateKeys.add(matched[1])
        }
    }
    return lines
        .map((line) => /^\s*([A-Z][A-Z0-9_]*)\s*=/u.exec(line))
        .filter((matched) => matched !== null)
        .map((matched) => matched[1])
        .filter((key) => !templateKeys.has(key))
}

/** 写入 key 的值；已存在则该行替换，否则追加到末尾 */
function setEnvValue(lines, key, value) {
    const index = findKeyLine(lines, key)
    if (index >= 0) {
        lines[index] = `${key}=${value}`
    } else {
        lines.push(`${key}=${value}`)
    }
}

if (!existsSync(envPath)) {
    copyFileSync(templatePath, envPath)
    console.log('[env] 已从 .env.example 创建 .env')
}

const lines = readFileSync(envPath, 'utf8').split(/\r?\n/u)
const templateLines = readFileSync(templatePath, 'utf8').split(/\r?\n/u)
const obsoleteKeys = findObsoleteKeys(lines, templateLines)
const addedKeys = appendMissingKeys(lines, templateLines)
const generatedKeys = []
const filledKeys = []

for (const key of ['CLOUDBASE_MASTER_KEY', 'CLOUDBASE_MASTER_KEY_NEXT']) {
    if (readEnvValue(lines, key) === null) {
        setEnvValue(lines, key, randomBytes(masterKeyLength).toString('base64'))
        generatedKeys.push(key)
    }
}

if (readEnvValue(lines, 'CLOUDBASE_ENV_ID') === null) {
    const envId = readEnvIdFromSettings()
    if (envId !== null) {
        setEnvValue(lines, 'CLOUDBASE_ENV_ID', envId)
        filledKeys.push('CLOUDBASE_ENV_ID')
    } else {
        console.warn('[env] 未找到插件配置 zhai.cloudbase.envId，请先在 VSCode 设置中填写环境 ID')
    }
}

writeFileSync(envPath, `${lines.join('\n')}\n`, 'utf8')

if (addedKeys.length > 0) {
    console.log(`[env] 已按模板补齐缺失键：${addedKeys.join('、')}`)
}
if (obsoleteKeys.length > 0) {
    console.warn(`[env] .env 中存在模板已移除的键：${obsoleteKeys.join('、')}（不会自动删除，确认后请手工清理）`)
}
if (generatedKeys.length > 0) {
    console.log(`[env] 已自动生成：${generatedKeys.join('、')}；请妥善备份 .env，遗失后历史密文无法解密`)
}
if (filledKeys.length > 0) {
    console.log(`[env] 已从插件配置填充：${filledKeys.join('、')}`)
}
