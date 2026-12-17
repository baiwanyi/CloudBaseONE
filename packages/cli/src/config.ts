/**
 * 函数配置类型：`function.config.ts` 通过 `defineFunctionConfig` 取得字面量约束与补全。
 * 复用约定：本模块只含类型与恒等函数，运行时不引入依赖，构建期由 esbuild 直接内联。
 * 关键约束：字段规则与 `scripts/build/lib/function-config.mjs` 的校验必须保持一致，
 * 改任一侧都要同步另一侧；配置必须是纯数据对象，不得在配置里 `require` 或做 I/O。
 */

/** 触发声明：http 需 `path`，timer 需 `name` 与 `schedule`，event 无需额外字段 */
export interface FunctionTrigger {
    readonly type: 'http' | 'event' | 'timer'
    /** http 触发的对外路径，必须以 `/` 开头 */
    readonly path?: string
    /** timer 触发器名称：同一函数内唯一，1–60 位字母、数字、下划线或连字符 */
    readonly name?: string
    /** timer 触发的 cron 表达式 */
    readonly schedule?: string
}

/** 单个云函数的部署配置 */
export interface FunctionConfig {
    /** 函数名，必须与目录名一致 */
    readonly name: string
    /** 超时秒数，1–900 */
    readonly timeout: number
    /** 内存档位，cbf 底座仅支持 1024 / 2048 / 3072 */
    readonly memorySize: 1024 | 2048 | 3072
    /** 运行时，如 Nodejs24.11 */
    readonly runtime: string
    /** 触发声明，非空数组；含 http 即构建为 Web 函数 */
    readonly triggers: readonly FunctionTrigger[]
    /** 该函数实际读取的必填环境变量；缺失会中止构建，不需要时写空数组 */
    readonly envKeys: readonly string[]
    /**
     * 该函数读取但允许缺省的环境变量：`.env` 未配置时跳过注入，不会中止构建。
     * 函数内必须自行处理缺省（读不到即走默认值），不得假设一定存在。
     */
    readonly optionalEnvKeys?: readonly string[]
    /**
     * 同步策略：`required` 表示消费方项目必须携带（如 health），`optional` 由消费方按需选择；
     * 缺省按 `optional` 处理，避免新增函数被强制同步。
     */
    readonly sync?: 'required' | 'optional'
}

/**
 * 声明函数配置：仅提供类型约束，运行时原样返回。
 * @param config 函数配置
 * @returns 同一份配置对象
 */
export function defineFunctionConfig(config: FunctionConfig): FunctionConfig {
    return config
}
