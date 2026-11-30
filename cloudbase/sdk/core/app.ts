/**
 * CloudBase 应用实例管理器：封装 SDK 初始化、凭证内存存储与 LRU 实例缓存。
 * 复用约定：所有能力模块通过 CloudBaseApp.getInstance 获取同一底层 app，禁止各自 init。
 * 关键约束：secretId/secretKey 仅由配置注入不落盘；auth 实例必须同步获取，禁止 await。
 */
import { createHash } from 'crypto'
import cloudbase from '@cloudbase/js-sdk'
import { isRecord } from './guards'
import { buildInitOptions } from './init-options'
import type { CloudBaseConfig, ParseContextResult } from '../types'

/** 底层 SDK 应用实例类型（由 SDK 返回值推导，避免依赖其内部命名空间声明） */
export type SdkApp = ReturnType<typeof cloudbase.init>
/** 底层 Auth 实例类型 */
export type SdkAuth = SdkApp['auth']
/** 底层数据库实例类型 */
export type SdkDatabase = ReturnType<SdkApp['database']>

/** LRU 缓存上限 */
const MAX_INSTANCES = 10

/** 实例缓存：Map 保持插入顺序，访问时 delete+set 刷新到末尾 */
const instances = new Map<string, CloudBaseApp>()

/** 凭证内存存储：同步/异步双形态共用同一 Map，避免 token 写入 localStorage */
const memoryStore = new Map<string, string>()
const memoryStorage = {
    mode: 'sync',
    getItem: (key: string): string | null => memoryStore.get(key) ?? null,
    setItem: (key: string, value: string): void => {
        memoryStore.set(key, value)
    },
    removeItem: (key: string): void => {
        memoryStore.delete(key)
    },
    clear: (): void => {
        memoryStore.clear()
    },
    getItemSync: (key: string): string | null => memoryStore.get(key) ?? null,
    setItemSync: (key: string, value: string): void => {
        memoryStore.set(key, value)
    },
    removeItemSync: (key: string): void => {
        memoryStore.delete(key)
    },
}

/** 缓存键：对完整凭证取 SHA-256 指纹，既避免碰撞又不泄露原文 */
function buildCacheKey(config: CloudBaseConfig): string {
    const fingerprint = createHash('sha256')
        .update([
            config.env,
            config.secretId ?? '',
            config.secretKey ?? '',
            config.sessionToken ?? '',
            config.accessKey ?? '',
        ].join('\u0000'))
        .digest('hex')
    return `env:${config.env}:${fingerprint}`
}

/**
 * CloudBase 应用实例管理器（单例 + LRU 淘汰）。
 * 【安全设计说明】密钥仅来自构造配置；getConfig() 返回脱敏副本；凭证仅存内存。
 */
export class CloudBaseApp {
    private readonly cacheKey: string
    private readonly config: CloudBaseConfig
    private app: SdkApp | null = null

    private constructor(config: CloudBaseConfig) {
        this.config = config
        this.cacheKey = buildCacheKey(config)
    }

    /**
     * 获取或创建实例。
     * @param config 初始化配置（env 必填）
     * @returns CloudBaseApp 实例
     * @throws 当 env 为空时抛出 Error
     */
    static getInstance(config: CloudBaseConfig): CloudBaseApp {
        if (!config.env) {
            throw new Error('CloudBase 环境 ID (env) 不能为空')
        }
        const key = buildCacheKey(config)
        const cached = instances.get(key)
        if (cached) {
            instances.delete(key)
            instances.set(key, cached)
            return cached
        }
        if (instances.size >= MAX_INSTANCES) {
            const firstKey = instances.keys().next().value
            if (firstKey !== undefined) {
                void instances.get(firstKey)?.destroy()
                instances.delete(firstKey)
            }
        }
        const app = new CloudBaseApp(config)
        app.initApp()
        instances.set(key, app)
        return app
    }

    /** 取最近访问/创建的实例，未初始化时返回 null（用于脱离显式配置的场景） */
    static getMostRecentInstance(): CloudBaseApp | null {
        const keys = [...instances.keys()]
        const last = keys[keys.length - 1]
        return last === undefined ? null : instances.get(last) ?? null
    }

    /** 初始化底层 V3 SDK（同步） */
    private initApp(): void {
        this.app = cloudbase.init(buildInitOptions(this.config, memoryStorage))
    }

    /** 获取底层 SDK 应用实例（同步） */
    get raw(): SdkApp {
        if (!this.app) {
            throw new Error('CloudBaseApp 尚未初始化，请先调用 getInstance()')
        }
        return this.app
    }

    /**
     * 同步获取 Auth 实例。
     * 【关键约束】SDK 的 auth 是带 then 拦截的 Proxy，禁止 await / Promise.resolve，
     * 否则会触发 "auth.then is not a function" 类错误；取得实例后直接同步调用其方法。
     */
    getAuth(): SdkAuth {
        const auth = this.raw.auth
        if (!auth) {
            throw new TypeError('app.auth 未初始化，无法获取 Auth 实例')
        }
        return auth
    }

    /** 同步获取已缓存的 SDK 实例，未初始化返回 null */
    getRawAppSync(): SdkApp | null {
        return this.app
    }

    /**
     * 解析云函数上下文（仅 Node 云函数环境有效）。
     * @param context 云函数入口的 context 参数
     * @returns 运行时环境信息；未初始化时返回空对象
     */
    parseContext(context: Record<string, unknown>): ParseContextResult {
        const app = this.getRawAppSync()
        if (!app) return {}
        // SDK 的 parseContext 声明要求 IContextParam 固定字段；运行时经记录形态动态调用，
        // 让调用方传入的云函数 context 原样透传，避免类型失配。
        const target: unknown = app
        if (typeof target !== 'object' || target === null || !('parseContext' in target)) return {}
        const parse = Reflect.get(target, 'parseContext')
        if (typeof parse !== 'function') return {}
        try {
            const result: unknown = Reflect.apply(parse, target, [context])
            return isRecord(result) ? result : {}
        } catch {
            return {}
        }
    }

    /** 获取数据库实例：项目内应优先使用 DatabaseService，此处供扩展能力使用 */
    getDatabase(): SdkDatabase {
        return this.raw.database()
    }

    /** 获取云存储实例：项目内应优先使用 StorageService，此处供扩展能力使用 */
    getStorage(): SdkApp['storage'] {
        return this.raw.storage
    }

    /** 获取不含密钥与私钥的配置快照 */
    getConfig(): Omit<CloudBaseConfig, 'secretId' | 'secretKey' | 'sessionToken' | 'credentials'> {
        const { secretId, secretKey, sessionToken, credentials, ...rest } = this.config
        void secretId
        void secretKey
        void sessionToken
        void credentials
        return rest
    }

    /** 销毁实例：移除缓存并等待会话清理完成（登出失败不影响销毁） */
    destroy(): Promise<void> {
        let signOutPromise: Promise<void> = Promise.resolve()
        if (this.app) {
            try {
                const auth = this.getAuth()
                if (auth && typeof auth.signOut === 'function') {
                    signOutPromise = Promise.resolve(auth.signOut()).then(() => undefined).catch(() => undefined)
                }
            } catch {
                // 会话清理失败不影响实例销毁
            }
        }
        this.app = null
        instances.delete(this.cacheKey)
        return signOutPromise
    }

    /** 清空所有实例缓存并等待全部会话清理完成 */
    static clearAll(): Promise<void> {
        const snapshot = [...instances.values()]
        instances.clear()
        return Promise.all(snapshot.map((app) => app.destroy())).then(() => undefined)
    }
}
