/**
 * 云函数集成测试配置：连独立测试环境的文档数据库，并把上游指向本地 mock 微信服务。
 * 复用约定：用例已统一迁到根目录 `__tests__/cloudbase/integration/`，root 指回项目根；
 * 通过 `WECHAT_API_ORIGIN` 把转发层的上游切到 mock，进程内构造双实例验证 CAS 行为。
 * 关键约束：只连测试 envId，不触碰生产环境；本配置不替换 SDK 桩，需在 Node 24 运行时执行——
 * SDK 的 Node 入口依赖 graceful-fs，在更高版本 Node 上加载会失败。
 */
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const projectRoot = fileURLToPath(new URL('..', import.meta.url))
const hasTestEnv = (process.env['CLOUDBASE_TEST_ENV_ID'] ?? '').length > 0

export default defineConfig({
    test: {
        root: projectRoot,
        environment: 'node',
        // 无 envId 时不加载集成测试文件：文件顶层会 import store 触发真实 SDK，
        // 在非 Node 24 运行时因 graceful-fs 加载失败，即使 describe.skipIf 也会报错。
        include: hasTestEnv ? ['__tests__/cloudbase/integration/**/*.test.ts'] : [],
        passWithNoTests: !hasTestEnv,
        // 用例之间存在数据库状态耦合，串行执行避免相互污染
        fileParallelism: false,
        testTimeout: 30000,
        hookTimeout: 30000,
        // SDK 的 node CJS 入口会 patch fs；被 Vite 转换时 fs 不可扩展会抛
        // graceful-fs.queue。用 shim 走 Node 原生 require，与云函数运行时一致。
        alias: {
            '@cloudbase/js-sdk': fileURLToPath(new URL('../__tests__/cloudbase/sdk-native-shim.cjs', import.meta.url)),
        },
        // 覆盖率报告只在 --coverage 时生成；阈值由 merge-coverage.mjs 合并两份报告后统一判定
        coverage: {
            provider: 'v8',
            reporter: ['json'],
            reportsDirectory: fileURLToPath(new URL('../cloudbase/coverage-integration', import.meta.url)),
            include: ['cloudbase/cloudfunctions/wechat/lib/**/*.ts', 'cloudbase/cloudfunctions/wechat/index.ts'],
        },
    },
})
