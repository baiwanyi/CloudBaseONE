/**
 * 函数配置加载：读取 `cloudfunctions/<name>/function.config.ts`，转译后校验并归一。
 * 复用约定：配置是函数目录内的唯一来源（name / timeout / memorySize / runtime / triggers / envKeys），
 * 构建脚本据此生成 cloudbaserc、注入 env、决定是否产出 Web 入口，不再维护全局登记表。
 * 关键约束：配置缺失或字段非法直接中止构建（fail-fast）；name 必须与目录名一致；
 * envKeys 必须显式声明（允许空数组表示不需要任何变量），禁止「默认注入全部变量」；
 * 含 http 触发时必须声明以 `/` 开头的 path。
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { buildSync } from 'esbuild'

/** 平台允许的内存档位（cbf 底座仅支持这三档） */
const ALLOWED_MEMORY = new Set([1024, 2048, 3072])

/** 允许的触发类型 */
const ALLOWED_TRIGGERS = new Set(['http', 'event', 'timer'])

/** 环境变量名规范：大写字母开头，仅含大写字母、数字与下划线 */
const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/u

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
        for (const trigger of triggers) {
            if (trigger === null || typeof trigger !== 'object' || !ALLOWED_TRIGGERS.has(trigger.type)) {
                problems.push(`triggers 条目 type 必须是 ${[...ALLOWED_TRIGGERS].join(' / ')}`)
                continue
            }
            if (trigger.type === 'http' && (typeof trigger.path !== 'string' || !trigger.path.startsWith('/'))) {
                problems.push('http 触发必须声明以 / 开头的 path')
            }
        }
    }

    const envKeys = Array.isArray(config.envKeys) ? config.envKeys : null
    if (envKeys === null) {
        problems.push('envKeys 必须是数组（显式声明该函数读取的环境变量；不需要时写空数组）')
    } else {
        const seen = new Set()
        for (const key of envKeys) {
            if (typeof key !== 'string' || !ENV_KEY_PATTERN.test(key)) {
                problems.push(`envKeys 条目不合规：${String(key)}`)
                continue
            }
            if (seen.has(key)) {
                problems.push(`envKeys 重复：${key}`)
            }
            seen.add(key)
        }
    }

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
        envKeys,
        sync,
        /// 是否为 Web（HTTP 直连）函数：存在 http 触发即需要生成的 server 入口与启动脚本
        isWeb: httpTrigger !== undefined,
        /// 网关路径：取第一个 http 触发的 path
        routePath: httpTrigger?.path ?? null,
    }
}
