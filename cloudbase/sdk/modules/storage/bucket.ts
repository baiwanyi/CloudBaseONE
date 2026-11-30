/**
 * 存储桶级操作：对应官方 PG 模式 app.storage.from(bucket) 的上传、签名与公网链接。
 * 复用约定：由 StorageService.bucket(name) 创建，底层 from() 延迟解析，传统与 PG 模式共用同一门面；
 * 读操作走重试，上传不自动重试，避免重复写入。
 * 关键约束：桶必须预先存在（否则 STORAGE_BUCKET_NOT_FOUND）；签名结果同时兼容
 * signedUrl 与 fullSignedURL 两种官方字段，返回值统一为 { signedUrl }。
 */
import { resolveUploadMeta, validateUploadParams } from './guard'
import type { CloudBaseApp } from '../../core'
import type {
    BucketUploadOptions,
    BucketUploadResult,
    FileBody,
    PublicUrlResult,
    SignedUrlResult,
    StorageSecurityConfig,
} from '../../types'
import { CloudBaseSdkError, isFunction, isRecord, readNumber, readString, toRecord, withRetry } from '../../core'

/** 存储桶门面 */
export class StorageBucket {
    private readonly app: CloudBaseApp
    private readonly name: string
    private readonly security: StorageSecurityConfig | null

    constructor(app: CloudBaseApp, name: string, security?: StorageSecurityConfig | null) {
        if (name.trim().length === 0) {
            throw new CloudBaseSdkError('STORAGE_INVALID_BUCKET', 'storage', '桶名不能为空')
        }
        this.app = app
        this.name = name
        this.security = security ?? null
    }

    /** 桶名 */
    get bucketName(): string {
        return this.name
    }

    /** 解析底层 storage.from(bucket)，缺失时给出明确错误 */
    private from(): Record<string, unknown> {
        const storage: unknown = this.app.raw.storage
        const from = isRecord(storage) ? storage['from'] : undefined
        if (!isFunction(from)) {
            throw new CloudBaseSdkError('STORAGE_BUCKET_UNAVAILABLE', 'storage', '当前 SDK 不支持 storage.from(bucket)')
        }
        return toRecord(Reflect.apply(from, storage, [this.name]))
    }

    /** 调用桶对象方法并解包 { data, error } */
    private async invoke<T>(method: string, args: unknown[], options?: { retry?: boolean }): Promise<T> {
        const target = this.from()
        const fn = target[method]
        if (!isFunction(fn)) {
            throw new CloudBaseSdkError(`STORAGE_METHOD_NOT_SUPPORTED:${method}`, 'storage', `桶对象不支持 ${method}`)
        }
        const call = (): Promise<unknown> => Promise.resolve(Reflect.apply(fn, target, args))
        try {
            const result: unknown = options?.retry === true ? await withRetry(call) : await call()
            if (isRecord(result) && isRecord(result['error'])) {
                throw CloudBaseSdkError.from(result['error'])
            }
            return (isRecord(result) && 'data' in result ? result['data'] : result) as T
        } catch (error) {
            if (CloudBaseSdkError.is(error)) throw error
            throw CloudBaseSdkError.from(error)
        }
    }

    /**
     * 上传对象到桶内。
     * @param path 桶内对象名（不含桶名）
     * @param file 文件内容（浏览器 File/Blob、Buffer 或本地路径）
     * @param options upsert/contentType/进度回调
     */
    async upload(path: string, file: FileBody, options?: BucketUploadOptions): Promise<BucketUploadResult> {
        if (path.trim().length === 0) {
            throw new CloudBaseSdkError('STORAGE_INVALID_PATH', 'storage', '对象路径不能为空')
        }
        // 桶级上传同样受安全白名单约束，避免绕过 StorageService.upload 的校验
        const meta = resolveUploadMeta(file, { mimeType: options?.contentType })
        validateUploadParams(path, meta.mimeType, meta.size, this.security ?? undefined)
        const data = await this.invoke<unknown>('upload', [path, file, {
            ...(options?.upsert === undefined ? {} : { upsert: options.upsert }),
            ...(options?.contentType === undefined ? {} : { contentType: options.contentType }),
            ...(options?.onUploadProgress === undefined ? {} : { onUploadProgress: options.onUploadProgress }),
        }])
        if (!isRecord(data)) {
            throw new CloudBaseSdkError('UPLOAD_RESULT_INVALID', 'storage', '桶上传结果结构无效')
        }
        const fullPath = readString(data, 'fullPath')
        const id = readString(data, 'id')
        return {
            path: readString(data, 'path') ?? path,
            ...(fullPath === undefined ? {} : { fullPath }),
            ...(id === undefined ? {} : { id }),
        }
    }

    /**
     * 创建桶内对象的签名链接。
     * @param path 桶内对象名
     * @param expiresIn 有效期秒数，默认 300
     */
    async createSignedUrl(path: string, expiresIn = 300): Promise<SignedUrlResult> {
        const data = await this.invoke<unknown>('createSignedUrl', [path, expiresIn], { retry: true })
        if (isRecord(data)) {
            const url = readString(data, 'fullSignedURL') ?? readString(data, 'signedUrl')
            if (url !== undefined) {
                const expiresAt = readNumber(data, 'expiresAt')
                return { signedUrl: url, ...(expiresAt === undefined ? {} : { expiresAt }) }
            }
        }
        throw new CloudBaseSdkError('SIGNED_URL_INVALID', 'storage', '签名链接结果无效')
    }

    /**
     * 获取桶内对象的公网链接（公开桶直链）。
     * @param path 桶内对象名
     */
    async getPublicUrl(path: string): Promise<PublicUrlResult> {
        const data = await this.invoke<unknown>('getPublicUrl', [path], { retry: true })
        const url = isRecord(data) ? readString(data, 'publicUrl') : typeof data === 'string' ? data : undefined
        if (url !== undefined) return { publicUrl: url }
        throw new CloudBaseSdkError('PUBLIC_URL_INVALID', 'storage', '公网链接结果无效')
    }
}
