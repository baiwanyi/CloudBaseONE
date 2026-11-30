/**
 * 云函数单元测试配置：不连数据库、不加载真实 SDK。
 * 复用约定：用例已统一迁到根目录 `__tests__/cloudbase/`，本配置把 root 指回项目根，
 * 使 `pnpm --dir cloudbase run test` 与根工程共用同一份测试目录；`@cloudbase/js-sdk` 被 alias 到
 * `__tests__/cloudbase/stubs` 的桩，因为其 Node 入口会拉起 tus / proper-lockfile / graceful-fs
 * 依赖链，在测试进程内与运行时冲突。
 * 关键约束：根 vitest 配置排除了 `__tests__/cloudbase/**`，两套环境互不干扰；
 * 集成测试使用独立配置（vitest.integration.config.mts），不受此处 alias 影响；
 * 本配置同时承载 unit 覆盖率（`--coverage` 时输出到 coverage-unit/），与集成覆盖率分开判定。
 */
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const sdkStubPath = fileURLToPath(new URL('../__tests__/cloudbase/stubs/js-sdk.ts', import.meta.url))

export default defineConfig({
    resolve: {
        alias: {
            '@cloudbase/js-sdk': sdkStubPath,
        },
    },
    test: {
        root: projectRoot,
        environment: 'node',
        include: ['__tests__/cloudbase/unit/**/*.test.ts'],
        testTimeout: 10000,
        // 覆盖率报告只在 --coverage 时生成；阈值不在此判定，由 merge-coverage.mjs 合并 unit + integration 后统一门禁
        coverage: {
            provider: 'v8',
            reporter: ['json'],
            reportsDirectory: fileURLToPath(new URL('../cloudbase/coverage-unit', import.meta.url)),
            include: ['cloudbase/cloudfunctions/wechat/lib/**/*.ts', 'cloudbase/cloudfunctions/wechat/index.ts'],
        },
    },
})
