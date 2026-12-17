/**
 * 云函数单元测试配置：不连数据库、不加载真实 SDK。
 * 复用约定：用例位于根目录 `__tests__/`，配置即在本文件同级，root 取仓库根即可；
 * `@cloudbase/js-sdk` 被 alias 到 `__tests__/stubs` 的桩，因为其 Node 入口会拉起
 * tus / proper-lockfile / graceful-fs 依赖链，在测试进程内与运行时冲突。
 * 关键约束：集成测试使用独立配置（vitest.integration.config.mts），不受此处 alias 影响；
 * 本配置同时承载 unit 覆盖率（`--coverage` 时输出到 coverage-unit/），覆盖率目标为共享层源码
 * 与对外 SDK 源码，与集成覆盖率分开判定。
 */
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const projectRoot = fileURLToPath(new URL('.', import.meta.url))
const sdkStubPath = fileURLToPath(new URL('./__tests__/stubs/js-sdk.ts', import.meta.url))

export default defineConfig({
    resolve: {
        alias: {
            '@cloudbase/js-sdk': sdkStubPath,
        },
    },
    test: {
        root: projectRoot,
        environment: 'node',
        include: ['__tests__/unit/**/*.test.ts'],
        setupFiles: [fileURLToPath(new URL('./__tests__/setup-env.ts', import.meta.url))],
        testTimeout: 10000,
        // 覆盖率报告只在 --coverage 时生成；阈值不在此判定，由 merge-coverage.mjs 合并 unit + integration 后统一门禁
        coverage: {
            provider: 'v8',
            reporter: ['json'],
            reportsDirectory: fileURLToPath(new URL('./coverage-unit', import.meta.url)),
            include: [
                'packages/admin-api/src/**/*.ts',
                'packages/ai/src/**/*.ts',
                'packages/device-auth/src/**/*.ts',
                'packages/runtime/src/**/*.ts',
                'packages/wechat-mini/src/**/*.ts',
                'sdk/**/*.ts',
            ],
        },
    },
})
