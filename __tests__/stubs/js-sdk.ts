/**
 * 单元测试用的 CloudBase SDK 桩：只在 `vitest.config.mts` 的 alias 下生效。
 * 复用约定：默认只提供类型形状，任何真实读写都抛错——测试若意外触库会立刻暴露；
 * SDK 契约测试通过 setMockApp 注入可编程的底层 app，验证方法调用与响应解包；
 * 小程序上下文测试通过 setMockCloudbaseContext 注入 getCloudbaseContext 返回值。
 * 关键约束：注入状态按测试文件隔离，resetMockSdk 必须清理，避免跨用例污染。
 */

/** 通用可编程对象：方法可返回 Promise 或同步值 */
type MockObject = Record<string, unknown>

/** 当前注入的底层 app；null 表示未注入，走默认拒绝行为 */
let mockApp: MockObject | null = null
/** 记录 cloudbase.init 接收的 options，供配置映射断言 */
let initOptions: unknown = null
/** getCloudbaseContext 的返回值：缺省空对象，表示当前调用没有微信上下文 */
let mockCloudbaseContext: MockObject = {}
/** getCloudbaseContext 的入参记录，供上下文透传断言 */
let cloudbaseContextCalls: unknown[] = []

/** 默认数据库桩：采集 init 配置时不触库，其余方法拒绝 */
const unsupported = (method: string) => (): never => {
    throw new Error(`单元测试不应访问数据库：${method}，请注入 mock 或改用集成测试`)
}

const defaultDatabase = {
    command: {
        inc: (value: number): number => value,
    },
    collection: unsupported('collection'),
    runCommands: unsupported('runCommands'),
}

const defaultApp = {
    database: (): typeof defaultDatabase => defaultDatabase,
}

/**
 * 注入可编程的底层 app（模拟 @cloudbase/js-sdk v3 的 init 返回值）。
 * 注入后所有方法调用直接转发，不再走默认拒绝行为。
 */
export function setMockApp(app: MockObject): void {
    mockApp = app
}

/** 取得注入的 app，未注入时返回 null */
export function getMockApp(): MockObject | null {
    return mockApp
}

/** 取得最近一次 init 的 options，供 buildInitOptions 断言 */
export function getInitOptions(): unknown {
    return initOptions
}

/** 注入 getCloudbaseContext 的返回值，模拟平台注入 WX_OPENID / WX_APPID / WX_UNIONID */
export function setMockCloudbaseContext(context: MockObject): void {
    mockCloudbaseContext = context
}

/** 取得 getCloudbaseContext 的入参记录，供入口 context 透传断言 */
export function getCloudbaseContextCalls(): readonly unknown[] {
    return cloudbaseContextCalls
}

/** 清理注入状态；每个 SDK 契约测试文件在 beforeEach 中调用 */
export function resetMockSdk(): void {
    mockApp = null
    initOptions = null
    mockCloudbaseContext = {}
    cloudbaseContextCalls = []
}

const sdkStub = {
    /** 与真实 SDK v3 一致：初始化时自动识别当前云函数环境 */
    SYMBOL_CURRENT_ENV: Symbol.for('CLOUDBASE_CURRENT_ENV'),
    init: (options: unknown): MockObject => {
        initOptions = options
        return mockApp ?? defaultApp
    },
    /** 模拟 Node 版官方上下文合并：记录入参并返回注入的上下文数据 */
    getCloudbaseContext: (context?: unknown): MockObject => {
        cloudbaseContextCalls.push(context)
        return mockCloudbaseContext
    },
}

export default sdkStub
