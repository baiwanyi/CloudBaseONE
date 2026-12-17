/**
 * 构建期环境变量与 cloudbaserc 生成：.env 解析、模板展开、根配置与函数级配置构造。
 * 复用约定：解析与展开都是纯函数，主脚本只负责读盘、遍历与写盘。
 * 关键约束：根配置不得携带 envVariables——展开值会把真实密钥带进版本库，模板又会被
 * 声明式部署当作字面量；函数级配置必须展开完整，残留模板由调用方判定并中止构建。
 */
import { existsSync, readFileSync } from 'node:fs'

/** 模板占位符：{{env.NAME}} */
const TEMPLATE_PATTERN = /\{\{env\.([A-Z0-9_]+)\}\}/gu

/** 解析 .env 取值：去成对引号并截断行内注释，避免把引号与注释写进云端环境变量 */
export function parseEnvValue(raw) {
    const trimmed = raw.trim()
    const quoted = /^(['"])(.*)\1$/u.exec(trimmed)
    if (quoted !== null) {
        return quoted[2]
    }
    const commentIndex = trimmed.indexOf(' #')
    return commentIndex === -1 ? trimmed : trimmed.slice(0, commentIndex).trim()
}

/** 读取 .env：文件不存在时返回空表，由展开后的残留模板检查兜底 */
export function loadEnvFile(envPath) {
    const values = {}
    if (!existsSync(envPath)) {
        return values
    }
    for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/u)) {
        const matched = /^(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$/u.exec(line.trim())
        if (matched !== null) {
            values[matched[1]] = parseEnvValue(matched[2])
        }
    }
    return values
}

/** 创建模板展开器：未配置或空值保留原样，交由调用方判定是否为残留 */
export function createEnvExpander(envValues) {
    return (value) => value.replace(TEMPLATE_PATTERN, (full, key) => {
        const configured = envValues[key]
        return typeof configured === 'string' && configured.trim() !== '' ? configured : full
    })
}

/** 必填环境变量键：任一为空即中止构建，避免空值覆盖云端注入后线上Credential缺失 */
export const REQUIRED_ENV_KEYS = ['CLOUDBASE_REGION', 'CLOUDBASE_ENV_ID', 'CLOUDBASE_APIKEY', 'CLOUDBASE_MASTER_KEY']

/** 校验展开后的环境变量：返回未配置或空白的必填键 */
export function findMissingRequiredKeys(values) {
    return REQUIRED_ENV_KEYS.filter((key) => typeof values[key] !== 'string' || values[key].trim() === '')
}

/**
 * 构造函数级环境变量：按函数白名单裁剪后展开。
 * 可选键未配置时跳过注入（由函数内走缺省值），必填键未配置计入 unresolvedKeys 供调用方中止构建。
 * @param {Record<string, string>} envTemplate 形如 { KEY: '{{env.KEY}}' } 的模板
 * @param {readonly string[] | undefined} allowList 函数级白名单，undefined 表示全部
 * @param {(value: string) => string} expand 模板展开器
 * @param {readonly string[]} optionalKeys 允许缺省的键，未配置时不注入也不报错
 * @returns {{ values: Record<string, string>, unresolvedKeys: string[], skippedKeys: string[] }}
 */
export function buildFunctionEnvVariables(envTemplate, allowList, expand, optionalKeys = []) {
    const optional = new Set(optionalKeys)
    const values = {}
    const unresolvedKeys = []
    const skippedKeys = []
    for (const [key, value] of Object.entries(envTemplate)) {
        if (allowList !== undefined && !allowList.includes(key)) {
            continue
        }
        const expanded = expand(value)
        if (expanded.includes('{{env.')) {
            if (optional.has(key)) {
                skippedKeys.push(key)
            } else {
                unresolvedKeys.push(key)
            }
            continue
        }
        values[key] = expanded
    }
    return { values, unresolvedKeys, skippedKeys }
}

/**
 * 提取可部署的定时触发器声明：只保留 timer 触发，输出 tcb 配置口径 { name, type, config }。
 * http 触发由部署时的 --httpFn 与网关路由处理，event 触发无需声明。
 * @param {unknown} triggers 函数配置中的 triggers 数组
 * @returns {Array<{ name: string, type: 'timer', config: string }>}
 */
function toDeployTimerTriggers(triggers) {
    if (!Array.isArray(triggers)) return []
    return triggers
        .filter((trigger) => trigger !== null && typeof trigger === 'object' && trigger.type === 'timer')
        .map((trigger) => ({ name: trigger.name, type: 'timer', config: trigger.schedule }))
}

/**
 * 构造根 cloudbaserc：只含函数清单、运行参数与定时触发器声明，刻意不写 envVariables 与网关路由。
 * 定时触发器声明供部署脚本读取并同步到云端，不写入函数级配置以免影响 fn deploy 行为。
 * @param {{ envId: string, functionConfigs: Array<{ name: string, timeout: number, memorySize: number, runtime: string, triggers?: unknown }>, functionDefaults: Record<string, unknown> }} input
 */
export function buildRootConfig({ envId, functionConfigs, functionDefaults }) {
    const rootFunctionDefaults = Object.fromEntries(
        Object.entries(functionDefaults).filter(([key]) => key !== 'envVariables'),
    )
    return {
        envId,
        version: '2.1',
        region: 'ap-shanghai',
        functionRoot: 'dist',
        functions: functionConfigs.map((config) => {
            const triggers = toDeployTimerTriggers(config.triggers)
            return {
                name: config.name,
                // handler 相对 dist/<函数名>/，产物入口固定是 index.js；与 dist 内侧配置保持一致
                handler: 'index.main',
                ...rootFunctionDefaults,
                // 函数级配置覆盖统一默认值，保证根配置与 dist 内侧逐字段一致
                timeout: config.timeout,
                memorySize: config.memorySize,
                runtime: config.runtime,
                ...(triggers.length > 0 ? { triggers } : {}),
            }
        }),
    }
}
