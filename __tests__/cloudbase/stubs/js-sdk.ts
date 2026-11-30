/**
 * 单元测试用的 CloudBase SDK 桩：只在 `vitest.config.mts` 的 alias 下生效。
 * 复用约定：单元测试不连数据库、不加载真实 SDK（其 Node 入口会拉起 tus/lockfile 依赖链）。
 * 关键约束：桩只提供类型形状，任何真实读写都会抛错——测试若意外触库会立刻暴露，而不是静默通过。
 */

/** 数据库桩：所有方法都抛出明确的错误 */
const unsupported = (): never => {
    throw new Error('单元测试不应访问数据库：请改用集成测试')
}

const databaseStub = {
    command: {
        inc: (value: number): number => value,
    },
    collection: (): never => unsupported(),
    runCommands: (): never => unsupported(),
}

const appStub = {
    database: (): typeof databaseStub => databaseStub,
}

export default {
    /** 与真实 SDK v3 一致：初始化时自动识别当前云函数环境 */
    SYMBOL_CURRENT_ENV: Symbol.for('CLOUDBASE_CURRENT_ENV'),
    init: (): typeof appStub => appStub,
}
