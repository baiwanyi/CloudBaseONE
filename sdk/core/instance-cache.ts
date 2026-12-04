/**
 * 应用实例 LRU 缓存：按完整配置指纹复用实例，容量打满时淘汰最久未访问者。
 * 复用约定：缓存键构造只依赖 CloudBaseConfig，不感知具体实例类型；淘汰副作用由调用方注入；
 * 本模块不引用 CloudBaseApp，避免实例管理与业务类互相依赖。
 * 关键约束：访问命中要刷新到 Map 末尾；淘汰回调在删除条目后执行，避免回调重入时读到待淘汰实例；
 * 指纹覆盖全部凭证字段但只输出摘要，不泄露原文。
 */
import { createHash } from 'crypto'
import type { CloudBaseConfig } from '../types'

/** 实例缓存契约 */
export interface InstanceCache<T> {
    /** 按配置生成稳定指纹键 */
    buildKey(config: CloudBaseConfig): string
    /** 读取并刷新访问顺序 */
    get(key: string): T | undefined
    /** 写入并按需淘汰最久未访问条目 */
    set(key: string, value: T): void
    /** 移除单个实例 */
    delete(key: string): void
    /** 取最近访问的实例 */
    mostRecent(): T | undefined
    /** 快照全部实例，供批量销毁先取列表再清空 */
    values(): T[]
    /** 清空缓存 */
    clear(): void
}

/** 对 context 做有界、确定性序列化：拒绝循环引用，Map/Set 转有序条目 */
function serializeContext(context: Record<string, unknown>): string {
    const seen = new WeakSet<object>()
    function normalize(value: unknown, depth: number): unknown {
        if (depth > 5) return '[depth-limit]'
        if (typeof value === 'bigint') throw new TypeError('context 不支持 BigInt')
        if (value === null || typeof value !== 'object') return value
        if (seen.has(value)) throw new TypeError('context 存在循环引用')
        seen.add(value)
        try {
            if (value instanceof Map) {
                const items: Array<[string, unknown]> = []
                value.forEach((item: unknown, key: unknown) => {
                    items.push([String(key), normalize(item, depth + 1)])
                })
                items.sort((left, right) => left[0].localeCompare(right[0]))
                return items
            }
            if (value instanceof Set) {
                const items: unknown[] = []
                value.forEach((item: unknown) => items.push(normalize(item, depth + 1)))
                items.sort((left, right) => String(left).localeCompare(String(right)))
                return items
            }
            if (Array.isArray(value)) return value.map((item) => normalize(item, depth + 1))
            const record: Record<string, unknown> = {}
            for (const key of Object.keys(value).sort()) {
                record[key] = normalize((value as Record<string, unknown>)[key], depth + 1)
            }
            return record
        } finally {
            seen.delete(value)
        }
    }
    return JSON.stringify(normalize(context, 0))
}

/** 创建实例缓存 */
export function createInstanceCache<T>(maxEntries: number, onEvict: (value: T) => void): InstanceCache<T> {
    const entries = new Map<string, T>()

    function buildKey(config: CloudBaseConfig): string {
        const fingerprint = createHash('sha256')
            .update(JSON.stringify({
                env: config.env,
                secretId: config.secretId ?? '',
                secretKey: config.secretKey ?? '',
                sessionToken: config.sessionToken ?? '',
                accessKey: config.accessKey ?? '',
                region: config.region ?? '',
                endPointMode: config.endPointMode ?? '',
                timeout: config.timeout ?? 0,
                lang: config.lang ?? '',
                auth: config.auth ?? {},
                credentials: config.credentials ?? {},
                context: serializeContext(config.context ?? {}),
            }))
            .digest('hex')
        return `env:${config.env}:${fingerprint}`
    }

    return {
        buildKey,
        get(key): T | undefined {
            const value = entries.get(key)
            if (value === undefined) return undefined
            entries.delete(key)
            entries.set(key, value)
            return value
        },
        set(key, value): void {
            if (maxEntries <= 0) return
            if (entries.has(key)) {
                entries.delete(key)
            } else if (entries.size >= maxEntries) {
                const oldestKey = entries.keys().next().value
                if (oldestKey !== undefined) {
                    const evicted = entries.get(oldestKey)
                    entries.delete(oldestKey)
                    if (evicted !== undefined) onEvict(evicted)
                }
            }
            entries.set(key, value)
        },
        delete(key): void {
            entries.delete(key)
        },
        mostRecent(): T | undefined {
            let last: T | undefined
            for (const value of entries.values()) last = value
            return last
        },
        values(): T[] {
            return [...entries.values()]
        },
        clear(): void {
            entries.clear()
        },
    }
}
