/**
 * CloudBase SDK 典型使用示例：集中展示初始化与各能力模块的调用方式。
 * 复用约定：示例函数均为纯演示，参数由调用方注入，不读取硬编码密钥；
 * 认证验证码、存储进度、聚合管道与事务均按官方文档形态书写。
 * 关键约束：本文件不会被 index.ts 导出，仅作为使用参考，避免示例副作用进入生产包。
 */
import {
    AIService,
    AuthAdmin,
    AuthClient,
    CloudBaseApp,
    CloudBaseSdkError,
    CloudRunService,
    DatabaseService,
    FunctionService,
    ModelService,
    StorageService,
    getErrorCategory,
    isRetryableErrorCode,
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
 * 示例：NoSQL 数据库增删改查、聚合与事务。
 * @example
 * const db = new DatabaseService(app)
 * await db.collection('todos').add({ title: '任务', done: false })
 * await db.runTransaction(async (tx) => tx.collection('todos').doc('id').update({ done: true }))
 */
export async function exampleDatabase(app: CloudBaseApp): Promise<void> {
    const db = new DatabaseService(app)
    await db.collection('todos').add({ title: '示例任务', done: false })

    const page = await db.collection('todos')
        .where({ done: false })
        .orderBy('createdAt', 'desc')
        .limit(10)
        .get()
    const total = await db.collection('todos').where({ done: false }).count()

    // 聚合：按官方链式阶段组装，end() 取结果
    const stats = await db.collection('todos')
        .aggregate()
        .match({ done: true })
        .group({ _id: '$priority', count: { $sum: 1 } })
        .sort({ count: -1 })
        .end<{ _id: string; count: number }>()

    // 事务：回调内只能使用 transaction 上下文
    await db.runTransaction(async (tx) => {
        const doc = await tx.collection('todos').doc('todo-1').get()
        if (doc.data.length === 0) throw new Error('文档不存在')
        await tx.collection('todos').doc('todo-1').update({ done: true })
    }, { times: 3 })

    console.log('待办数量', total.total, '首页', page.data.length, '分组数', stats.data.length)
}

/**
 * 示例：客户端认证（用户名/验证码登录、状态订阅）与服务端签发票据。
 * @example
 * const auth = new AuthClient(() => app.getAuth())
 * await auth.signInWithPassword({ username: 'editor', password: '***' })
 * const token = await auth.getAccessToken()
 */
export async function exampleAuth(app: CloudBaseApp): Promise<string | null> {
    const auth = new AuthClient(() => app.getAuth())

    // 用户名密码登录（官方 signInWithPassword({ username, password })）
    await auth.signInWithPassword({ username: 'editor', password: 'your-password' })

    // 验证码登录：signUp / signInWithOtp 返回的 verifyOtp 闭包只接收 token
    const otp = await auth.signInWithOtp({ email: 'user@example.com' })
    if (otp.verifyOtp !== undefined) {
        await otp.verifyOtp({ token: '123456' })
    }

    // 状态订阅：官方签名为 (event, session)
    const unsubscribe = auth.onAuthStateChange((event, session) => {
        console.log('登录态变化', event, session?.accessToken)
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
    const result = await fn.callFunction<{ message: string }>({
        name: 'hello',
        data: { name: 'CloudBase' },
        parse: true,
        retry: false,
    })
    console.log('云函数结果', result.result?.message)
    await fn.callApi('my-connector', { method: 'get', url: '/users' })
}

/**
 * 示例：云存储上传（含进度）、临时链接、桶级操作与删除。
 * @example
 * const storage = new StorageService(app).configureSecurity({ allowedExtensions: ['png'] })
 * const { fileID } = await storage.upload({ cloudPath: 'avatars/a.png', filePath: file, onUploadProgress })
 */
export async function exampleStorage(app: CloudBaseApp, file: Buffer): Promise<void> {
    const storage = new StorageService(app).configureSecurity({
        allowedExtensions: ['png', 'jpg'],
        maxFileSize: 5 * 1024 * 1024,
    })

    const uploaded = await storage.upload({
        cloudPath: 'avatars/a.png',
        filePath: file,
        onUploadProgress: ({ loaded, total }) => {
            if (total > 0) console.log('上传进度', Math.round((loaded * 100) / total))
        },
    })

    const temp = await storage.getTempFileUrls([{ fileID: uploaded.fileID, maxAge: 600 }])
    console.log('临时链接', temp.fileList[0]?.tempFileURL)

    // 桶级操作：对应官方 PG 模式 storage.from(bucket)
    const bucket = storage.bucket('covers')
    await bucket.upload('a.png', file, { upsert: true })
    const signed = await bucket.createSignedUrl('a.png', 600)
    console.log('桶内签名链接', signed.signedUrl)

    // 删除需逐项检查 code，避免把「部分失败」当成成功
    const removed = await storage.remove([uploaded.fileID])
    if (removed.fileList.some((item) => item.code !== undefined)) {
        console.warn('部分文件删除失败', removed.fileList)
    }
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
 * 示例：数据模型 CRUD（`app.models`，数据由文档数据库承载）。
 * @example
 * const todo = new ModelService(app).get('todo')
 * await todo.add({ title: '新任务' })
 */
export async function exampleModel(app: CloudBaseApp): Promise<void> {
    const todo = new ModelService(app).get('todo')
    await todo.add({ title: '新任务' })
    const list = await todo.list({ pageSize: 10, pageNumber: 1 })
    console.log('模型记录', list.data.length)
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

/**
 * 示例：统一错误处理——按 SDK 错误码分类决定提示与重试。
 * @example
 * try { await db.collection('todos').add({ title: 'x' }) } catch (e) { handle(e) }
 */
export async function exampleErrorHandling(app: CloudBaseApp): Promise<void> {
    try {
        await new DatabaseService(app).collection('todos').add({ title: 'x' })
    } catch (error) {
        if (CloudBaseSdkError.is(error)) {
            const category = getErrorCategory(error.code)
            console.warn('数据库操作失败', category, error.code, error.message)
            if (isRetryableErrorCode(error.code)) {
                console.warn('该错误属于可重试性质，读操作可退避重试')
            }
        }
        throw error
    }
}
