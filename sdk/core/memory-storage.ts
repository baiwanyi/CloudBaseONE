/**
 * 内存凭证存储：按环境 ID 命名空间隔离，符合官方 SimpleStorage 的异步/同步双形态契约。
 * 复用约定：CloudBaseApp 通过本模块创建实例级存储，禁止各处自行持有全局 Map。
 * 关键约束：凭证只存内存不落盘；clearAllMemoryStorage 仅在全部实例销毁后调用。
 */
import type { MemoryStorage } from './init-options'

/** 全局凭证存储：键为 `${env}\u0000${key}`，按环境隔离 */
const memoryStore = new Map<string, string>()

/** 构造符合官方 SimpleStorage 契约的内存存储 */
export function createMemoryStorage(env: string): MemoryStorage {
    const scopedKey = (key: string): string => `${env}\u0000${key}`
    return {
        mode: 'sync',
        getItem: (key: string): Promise<string | null> => Promise.resolve(memoryStore.get(scopedKey(key)) ?? null),
        setItem: (key: string, value: string): Promise<void> => {
            memoryStore.set(scopedKey(key), value)
            return Promise.resolve()
        },
        removeItem: (key: string): Promise<void> => {
            memoryStore.delete(scopedKey(key))
            return Promise.resolve()
        },
        clear: (): void => {
            const prefix = `${env}\u0000`
            for (const key of memoryStore.keys()) {
                if (key.startsWith(prefix)) memoryStore.delete(key)
            }
        },
        getItemSync: (key: string): string | null => memoryStore.get(scopedKey(key)) ?? null,
        setItemSync: (key: string, value: string): void => {
            memoryStore.set(scopedKey(key), value)
        },
        removeItemSync: (key: string): void => {
            memoryStore.delete(scopedKey(key))
        },
    }
}

/** 清空全部环境的内存凭证：仅供 CloudBaseApp.clearAll() 在实例销毁后调用 */
export function clearAllMemoryStorage(): void {
    memoryStore.clear()
}
