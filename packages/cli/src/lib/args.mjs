/**
 * 轻量参数解析：支持 `--key value`、`--key=value`、`-e value` 与布尔开关。
 * 复用约定：只做分词与归类，不做取值校验；缺参、互斥与默认值由各命令判定。
 * 关键约束：位置参数保持原顺序；以 `-` 开头的值不会被误判为位置参数。
 */

/** 布尔标志白名单：这些标志永不消耗下一个 token，避免把子命令名当成取值吞掉 */
const BOOLEAN_FLAGS = new Set([
    'json', 'dry-run', 'verbose', 'version', 'v', 'help', 'h', 'list', 'device',
    'fail-on-budget', 'update-baseline', 'report', 'allow-empty-env-id', 'watch', 'w', 'yes',
])

/** 取值型标志白名单：这些标志允许以 `-` 开头的值（如负数） */
const VALUE_FLAGS = new Set(['port', 'only', 'event', 'base', 'group', 'from', 'env-id', 'name'])

/** 判断是否为布尔标志（`--no-x` 同为布尔） */
function isBooleanFlag(name) {
    return BOOLEAN_FLAGS.has(name) || name.startsWith('no-')
}

/**
 * 解析命令行参数。
 * @param {readonly string[]} argv 去掉 node 与脚本名后的参数
 * @returns {{ positionals: string[], flags: Record<string, string | true> }}
 */
export function parseArgs(argv) {
    const positionals = []
    const flags = {}
    for (let index = 0; index < argv.length; index += 1) {
        const token = argv[index]
        if (typeof token !== 'string' || token.length === 0) {
            continue
        }
        if (token === '--') {
            positionals.push(...argv.slice(index + 1))
            break
        }
        if (!token.startsWith('-')) {
            positionals.push(token)
            continue
        }
        const isLong = token.startsWith('--')
        const body = isLong ? token.slice(2) : token.slice(1)
        const separator = body.indexOf('=')
        if (separator >= 0) {
            flags[body.slice(0, separator)] = body.slice(separator + 1)
            continue
        }
        const next = argv[index + 1]
        const nextIsBoolean = typeof next === 'string' && next.startsWith('-') && isBooleanFlag(next.replace(/^--?/u, ''))
        if (!isBooleanFlag(body) && next !== undefined && !nextIsBoolean
            && (!next.startsWith('-') || VALUE_FLAGS.has(body))) {
            flags[body] = next
            index += 1
            continue
        }
        flags[body] = true
    }
    return { positionals, flags }
}

/**
 * 读取布尔开关：`--flag` 为 true，`--no-flag` 为 false。
 * @param {Record<string, string | true>} flags
 * @param {string} name 开关名（不带前缀）
 * @returns {boolean}
 */
export function readFlag(flags, name) {
    if (flags[`no-${name}`] !== undefined) {
        return false
    }
    return flags[name] === true || flags[name] === 'true'
}

/**
 * 读取字符串取值。
 * @param {Record<string, string | true>} flags
 * @param {string} name
 * @returns {string | null}
 */
export function readValue(flags, name) {
    const value = flags[name]
    return typeof value === 'string' && value.length > 0 ? value : null
}
