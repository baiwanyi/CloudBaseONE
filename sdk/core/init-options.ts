/**
 * CloudBase 初始化配置组装：把公开配置映射为官方 V3 SDK 的 init 入参。
 * 复用约定：buildInitOptions 为纯函数，由 CloudBaseApp 在初始化时调用，便于单测覆盖。
 * 关键约束：凭证零落盘依赖注入的 storage；lang/context 声明狭窄经 Reflect 注入，不写入公开类型。
 */
import type { CloudBaseConfig } from '../types'

/** 凭证内存存储契约：异步方法与官方 SimpleStorage 对齐，同步方法供无 async 上下文使用 */
export interface MemoryStorage {
    mode: string
    getItem: (key: string) => Promise<string | null>
    setItem: (key: string, value: string) => Promise<void>
    removeItem: (key: string) => Promise<void>
    clear: () => void
    getItemSync: (key: string) => string | null
    setItemSync: (key: string, value: string) => void
    removeItemSync: (key: string) => void
}

/**
 * 组装 SDK 初始化参数。
 * @param config 公开配置
 * @param memoryStorage 内存凭证存储
 * @returns 可直接传给 cloudbase.init 的对象
 */
export function buildInitOptions(
    config: CloudBaseConfig,
    memoryStorage: MemoryStorage,
): Record<string, unknown> {
    const options: Record<string, unknown> = {
        env: config.env,
        ...(config.secretId ? { secretId: config.secretId } : {}),
        ...(config.secretKey ? { secretKey: config.secretKey } : {}),
        ...(config.sessionToken ? { sessionToken: config.sessionToken } : {}),
        ...(config.region ? { region: config.region } : {}),
        ...(config.accessKey ? { accessKey: config.accessKey } : {}),
        ...(config.timeout !== undefined ? { timeout: config.timeout } : {}),
        ...(config.credentials
            ? {
                  credentials: {
                      private_key: config.credentials.privateKey,
                      private_key_id: config.credentials.privateKeyId,
                      env_id: config.credentials.envId,
                  },
              }
            : {}),
        endPointMode: config.endPointMode ?? 'GATEWAY',
        persistence: config.auth?.persistence ?? 'none',
        auth: {
            detectSessionInUrl: config.auth?.detectSessionInUrl ?? false,
        },
    }
    Reflect.set(options, 'storage', memoryStorage)
    if (config.lang) Reflect.set(options, 'lang', config.lang)
    if (config.context) Reflect.set(options, 'context', config.context)
    return options
}
