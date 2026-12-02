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

/** 创建实例缓存 */
export function createInstanceCache<T>(maxEntries: number, onEvict: (value: T) => void): InstanceCache<T> {
    const entries = new Map<string, T>()

    function buildKey(config: CloudBaseConfig): string {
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
            if (!entries.has(key) && entries.size >= maxEntries) {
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
            const keys = [...entries.keys()]
            const last = keys[keys.length - 1]
            return last === undefined ? undefined : entries.get(last)
        },
        values(): T[] {
            return [...entries.values()]
        },
        clear(): void {
            entries.clear()
        },
    }
}
