/**
 * 环境变量探针：按调用方声明的必填/可选清单判定配置就绪度。
 * 复用约定：接收 env 快照的纯函数，不读取 process.env；形状校验经 validate 回调注入，
 * 使「什么算合法」由业务声明、「是否就绪」由本模块统一口径。
 * 关键约束：只返回缺失项名称，绝不回显取值；可选键缺失不视为缺失，填写非法则计入。
 */

/** 探针声明：必填键、可选键与形状校验回调 */
export interface EnvProbeSpec {
    readonly required?: readonly string[]
    readonly optional?: readonly string[]
    /** 返回 false 表示该键取值非法；对必填键与已填写的可选键生效 */
    readonly validate?: (name: string, value: string) => boolean
}

/** 探针结果：ready 为 false 时 missingKeys 指出缺失或非法项名称 */
export interface EnvProbeResult {
    readonly ready: boolean
    readonly missingKeys: readonly string[]
}

/** 取非空字符串配置：未设置与空白视同未设置 */
function readNonEmpty(env: Record<string, string | undefined>, name: string): string | null {
    if (!Object.prototype.hasOwnProperty.call(env, name)) {
        return null
    }
    const raw = env[name]
    if (typeof raw !== 'string') {
        return null
    }
    const trimmed = raw.trim()
    return trimmed === '' ? null : trimmed
}

/** 判定配置就绪度：不做任何 I/O，也不修改入参 */
export function probeEnv(env: Record<string, string | undefined>, spec: EnvProbeSpec): EnvProbeResult {
    const missingKeys: string[] = []
    const validate = spec.validate

    for (const name of spec.required ?? []) {
        const value = readNonEmpty(env, name)
        if (value === null || (validate !== undefined && !validate(name, value))) {
            missingKeys.push(name)
        }
    }

    for (const name of spec.optional ?? []) {
        const value = readNonEmpty(env, name)
        if (value !== null && validate !== undefined && !validate(name, value)) {
            missingKeys.push(name)
        }
    }

    return { ready: missingKeys.length === 0, missingKeys }
}
