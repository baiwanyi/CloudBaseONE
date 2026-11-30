/**
 * CloudBase SDK 典型使用示例：集中展示初始化与各能力模块的调用方式。
 * 复用约定：示例函数均为纯演示，参数由调用方注入，不读取硬编码密钥。
 * 关键约束：本文件不会被 index.ts 导出，仅作为使用参考，避免示例副作用进入生产包。
 */
import {
    AIService,
    AuthAdmin,
    AuthClient,
    CloudBaseApp,
    CloudRunService,
    DatabaseService,
    FunctionService,
    ModelService,
    MySQLClient,
    StorageService,
} from './index'
import type { CloudBaseConfig } from './types'

/**
 * 示例：初始化应用（云函数内使用 SYMBOL_CURRENT_ENV，服务端脚本显式注入密钥）。
 * @example
 * const app = CloudBaseApp.getInstance({ env: 'your-env-id' })
 */
export function exampleInit(config: CloudBaseConfig): CloudBaseApp {
    return CloudBaseApp.getInstance(config)
}

/**
 * 示例：NoSQL 数据库增删改查与聚合查询。
 * @example
 * const db = new DatabaseService(app)
 * await db.collection('todos').add({ title: '任务', done: false })
 * const { data } = await db.collection('todos').where({ done: false }).orderBy('createdAt', 'desc').limit(10).get()
 */
export async function exampleDatabase(app: CloudBaseApp): Promise<void> {
    const db = new DatabaseService(app)
    await db.collection('todos').add({ title: '示例任务', done: false })
    const query = db.collection('todos').where({ done: false }).orderBy('createdAt', 'desc').limit(10)
    const page = await query.get()
    const total = await query.count()
    console.log('待办数量', total.total, '首页', page.data.length)
}

/**
 * 示例：客户端认证（登录、取令牌、订阅状态）与服务端签发票据。
 * @example
 * const auth = new AuthClient(() => app.getAuth())
 * await auth.signInWithPassword({ email: 'a@b.com', password: '***' })
 * const token = await auth.getAccessToken()
 */
export async function exampleAuth(app: CloudBaseApp): Promise<string | null> {
    const auth = new AuthClient(() => app.getAuth())
    await auth.signInWithPassword({ email: 'user@example.com', password: 'your-password' })
    const unsubscribe = auth.onAuthStateChange((event) => {
        console.log('登录态变化', event.event, event.isLoggedIn)
    })
    const token = await auth.getAccessToken()
    unsubscribe()
    const admin = new AuthAdmin(() => app.getAuth())
    await admin.createTicket('user-uid')
    return token
}

/**
 * 示例：调用云函数、API 连接器与解析上下文。
 * @example
 * const fn = new FunctionService(app)
 * const result = await fn.callFunction({ name: 'hello', data: { name: 'CloudBase' } })
 */
export async function exampleFunctions(app: CloudBaseApp): Promise<void> {
    const fn = new FunctionService(app)
    const result = await fn.callFunction<{ message: string }>({ name: 'hello', data: { name: 'CloudBase' } })
    console.log('云函数结果', result.result?.message)
    await fn.callApi('my-connector', { method: 'get', url: '/users' })
}

/**
 * 示例：云存储上传、签名链接与下载。
 * @example
 * const storage = new StorageService(app).configureSecurity({ allowedExtensions: ['png'] })
 * const { fileID } = await storage.upload({ cloudPath: 'avatars/a.png', fileBody: buffer })
 */
export async function exampleStorage(app: CloudBaseApp, fileBody: Buffer): Promise<void> {
    const storage = new StorageService(app).configureSecurity({
        allowedExtensions: ['png', 'jpg'],
        maxFileSize: 5 * 1024 * 1024,
    })
    const uploaded = await storage.upload({ cloudPath: 'avatars/a.png', fileBody })
    const signed = await storage.createSignedUrl(uploaded.fileID, 600)
    console.log('签名链接', signed.signedUrl)
}

/**
 * 示例：AI 文本生成与流式生成。
 * @example
 * const ai = new AIService(app)
 * const model = ai.createModel('cloudbase')
 * const { text } = await model.generateText({ model: 'hunyuan-lite', messages: [...] })
 */
export async function exampleAI(app: CloudBaseApp): Promise<string> {
    const ai = new AIService(app)
    const model = ai.createModel('cloudbase')
    const result = await model.generateText({
        model: 'hunyuan-lite',
        messages: [{ role: 'user', content: '用一句话介绍 CloudBase' }],
    })
    return result.text
}

/**
 * 示例：数据模型 CRUD 与 MySQL 链式查询。
 * @example
 * const todo = new ModelService(app).get('todo')
 * await todo.add({ title: '新任务' })
 * const rows = await new MySQLClient(app).from('users').select('id,name').eq('status', 1).limit(10)
 */
export async function exampleModelAndMySQL(app: CloudBaseApp): Promise<void> {
    const todo = new ModelService(app).get('todo')
    await todo.add({ title: '新任务' })
    const list = await todo.list({ pageSize: 10, pageNumber: 1 })
    console.log('模型记录', list.data.length)

    const rows = await new MySQLClient(app).from('users').select('id,name').eq('status', 1).order('id').limit(10)
    console.log('MySQL 记录', rows.data.length)
}

/**
 * 示例：云托管服务部署与查询。
 * @example
 * const run = new CloudRunService(app)
 * await run.deploy({ serviceName: 'api', dockerImage: 'ccr.ccs.tencentyun.com/ns/api:latest' })
 */
export async function exampleCloudRun(app: CloudBaseApp): Promise<void> {
    const run = new CloudRunService(app)
    await run.deploy({ serviceName: 'api', dockerImage: 'ccr.ccs.tencentyun.com/ns/api:latest' })
    const services = await run.listServices()
    console.log('服务数量', services.length)
}
