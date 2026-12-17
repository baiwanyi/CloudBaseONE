/**
 * 函数配置加载：读取 `cloudfunctions/<name>/function.config.ts`，转译后校验并归一。
 * 复用约定：配置是函数目录内的唯一来源（name / timeout / memorySize / runtime / triggers / envKeys），
 * 构建脚本据此生成 cloudbaserc、注入 env、决定是否产出 Web 入口，不再维护全局登记表。
 * 关键约束：配置缺失或字段非法直接中止构建（fail-fast）；name 必须与目录名一致；
 * envKeys 必须显式声明（允许空数组表示不需要任何变量），禁止「默认注入全部变量」；
 * optionalEnvKeys 可省略，其键不得与 envKeys 重复；
 * 含 http 触发时必须声明以 `/` 开头的 path；timer 触发必须声明合法 name 与 schedule，
 * 名称在同一函数内唯一，且不得与 http 触发混用（平台不支持 Web 函数绑定定时触发器）。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { buildSync } from 'esbuild'

/** 平台允许的内存档位（cbf 底座仅支持这三档） */
const ALLOWED_MEMORY = new Set([1024, 2048, 3072])

/** 允许的触发类型 */
const ALLOWED_TRIGGERS = new Set(['http', 'event', 'timer'])

/** 定时触发器名称规范：1–60 位字母、数字、下划线或连字符 */
const TIMER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,60}$/u

/** 定时触发器 cron 表达式长度上限：平台表达式远小于该值，超限视为配置错误 */
const MAX_CRON_LENGTH = 128

/** 环境变量名规范：大写字母开头，仅含大写字母、数字与下划线 */
const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/u

/** 判断字符串是否含控制字符：逐字符检查 C0 与 DEL，避免用含控制字符范围的正则 */
function hasControlChars(value) {
    for (const char of value) {
        const code = char.codePointAt(0) ?? 0
        if (code <= 0x1f || code === 0x7f) return true
    }
    return false
}

/**
 * 校验一组环境变量键：数组、命名规范、不与已占用键重复。
 * @param {unknown} value 配置值，undefined 表示未声明
 * @param {string} label 报错时的字段名
 * @param {Set<string>} occupied 已被其它字段占用的键
 * @param {boolean} isRequired 为真时 undefined 视为错误
 * @returns {{ keys: string[], problems: string[] }}
 */
function collectEnvKeys(value, label, occupied, isRequired) {
    if (value === undefined) {
        return {
            keys: [],
            problems: isRequired ? [`${label} 必须是数组（显式声明该函数读取的环境变量；不需要时写空数组）`] : [],
        }
    }
    if (!Array.isArray(value)) {
        return { keys: [], problems: [`${label} 必须是数组`] }
    }
    const problems = []
    const keys = []
    const seen = new Set(occupied)
    for (const key of value) {
        if (typeof key !== 'string' || !ENV_KEY_PATTERN.test(key)) {
            problems.push(`${label} 条目不合规：${String(key)}`)
            continue
        }
        if (seen.has(key)) {
            problems.push(`${label} 重复或与 envKeys 冲突：${key}`)
            continue
        }
        seen.add(key)
        keys.push(key)
    }
    return { keys, problems }
}

/**
 * 读取并校验函数配置。
 * @param {string} functionDir 函数目录绝对路径
 * @param {string} functionName 目录名，必须与配置中的 name 一致
 * @returns {{ name: string, timeout: number, memorySize: number, runtime: string, triggers: Array<Record<string, unknown>>, envKeys: string[], isWeb: boolean, routePath: string | null }}
 */
export function loadFunctionConfig(functionDir, functionName) {
    const configPath = path.join(functionDir, 'function.config.ts')
    if (!existsSync(configPath)) {
        throw new Error(`[build] ${functionName}/ 缺少 function.config.ts，无法确定部署参数与环境变量`)
    }

    const result = buildSync({
        entryPoints: [configPath],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        target: 'node24',
        write: false,
        logLevel: 'silent',
    })
    const output = result.outputFiles?.[0]
    if (output === undefined) {
        throw new Error(`[build] ${functionName}/function.config.ts 转译无输出`)
    }

    const sandbox = {
        module: { exports: {} },
        exports: {},
        require: (id) => {
            throw new Error(`[build] ${functionName}/function.config.ts 不允许 require('${id}')，配置必须是纯数据`)
        },
    }
    runInNewContext(output.text, sandbox)

    const exported = sandbox.module.exports
    const rawConfig = exported !== null && typeof exported === 'object' && 'default' in exported
        ? exported.default
        : exported
    return validate(rawConfig, functionName)
}

/**
 * 校验配置并归一为构建期结构。
 * @param {unknown} config 配置对象
 * @param {string} functionName 目录名
 */
function validate(config, functionName) {
    if (config === null || typeof config !== 'object') {
        throw new Error(`[build] ${functionName}/function.config.ts 必须默认导出一个对象`)
    }
    const problems = []
    if (config.name !== functionName) {
        problems.push(`name 必须与目录名一致（期望 ${functionName}，实际 ${String(config.name)}）`)
    }
    if (!Number.isInteger(config.timeout) || config.timeout <= 0 || config.timeout > 900) {
        problems.push('timeout 必须是 1–900 的整数秒')
    }
    if (!ALLOWED_MEMORY.has(config.memorySize)) {
        problems.push(`memorySize 仅支持 ${[...ALLOWED_MEMORY].join(' / ')}`)
    }
    if (typeof config.runtime !== 'string' || config.runtime.length === 0) {
        problems.push('runtime 必须是非空字符串（如 Nodejs24.11）')
    }

    const triggers = Array.isArray(config.triggers) ? config.triggers : null
    if (triggers === null || triggers.length === 0) {
        problems.push('triggers 必须是非空数组')
    } else {
        const timerNames = new Set()
        for (const trigger of triggers) {
            if (trigger === null || typeof trigger !== 'object' || !ALLOWED_TRIGGERS.has(trigger.type)) {
                problems.push(`triggers 条目 type 必须是 ${[...ALLOWED_TRIGGERS].join(' / ')}`)
                continue
            }
            if (trigger.type === 'http' && (typeof trigger.path !== 'string' || !trigger.path.startsWith('/'))) {
                problems.push('http 触发必须声明以 / 开头的 path')
            }
            if (trigger.type === 'timer') {
                if (typeof trigger.name !== 'string' || !TIMER_NAME_PATTERN.test(trigger.name)) {
                    problems.push('timer 触发必须声明合法 name（1–60 位字母、数字、下划线或连字符）')
                } else if (timerNames.has(trigger.name)) {
                    problems.push(`timer 触发器名称重复：${trigger.name}`)
                } else {
                    timerNames.add(trigger.name)
                }
                const schedule = trigger.schedule
                const isValidSchedule = typeof schedule === 'string'
                    && schedule.trim().length > 0
                    && schedule.length <= MAX_CRON_LENGTH
                    && !hasControlChars(schedule)
                if (!isValidSchedule) {
                    problems.push(`timer 触发 ${typeof trigger.name === 'string' ? trigger.name : ''} 必须声明非空 schedule（cron 表达式，不超过 ${MAX_CRON_LENGTH} 字符且不含控制字符）`)
                }
            }
        }
        // 平台限制：Web（http）函数不支持绑定定时触发器，在构建期拦截避免部署后才暴露
        const hasHttpTrigger = triggers.some((trigger) => trigger !== null && typeof trigger === 'object' && trigger.type === 'http')
        const hasTimerTrigger = triggers.some((trigger) => trigger !== null && typeof trigger === 'object' && trigger.type === 'timer')
        if (hasHttpTrigger && hasTimerTrigger) {
            problems.push('http 函数不支持声明 timer 触发器（平台限制，请拆分为独立事件函数）')
        }
    }

    const envKeyCheck = collectEnvKeys(config.envKeys, 'envKeys', new Set(), true)
    problems.push(...envKeyCheck.problems)
    const optionalKeyCheck = collectEnvKeys(config.optionalEnvKeys, 'optionalEnvKeys', new Set(envKeyCheck.keys), false)
    problems.push(...optionalKeyCheck.problems)

    // 同步策略：required 必选、optional 按需；缺省 optional，避免新函数被强制同步
    const sync = config.sync ?? 'optional'
    if (sync !== 'required' && sync !== 'optional') {
        problems.push("sync 只能是 'required' 或 'optional'")
    }

    if (problems.length > 0) {
        throw new Error(`[build] ${functionName}/function.config.ts 校验失败：\n- ${problems.join('\n- ')}`)
    }

    const httpTrigger = triggers.find((trigger) => trigger.type === 'http')
    return {
        name: config.name,
        timeout: config.timeout,
        memorySize: config.memorySize,
        runtime: config.runtime,
        triggers,
        envKeys: envKeyCheck.keys,
        optionalEnvKeys: optionalKeyCheck.keys,
        sync,
        /// 是否为 Web（HTTP 直连）函数：存在 http 触发即需要生成的 server 入口与启动脚本
        isWeb: httpTrigger !== undefined,
        /// 网关路径：取第一个 http 触发的 path
        routePath: httpTrigger?.path ?? null,
    }
}
