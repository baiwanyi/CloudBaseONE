/**
 * CloudBase 云存储服务：上传/下载/删除/签名链接/公网链接与桶级操作，含安全校验与结果归一。
 * 复用约定：storage 实例由 CloudBaseApp 提供；读操作走重试，上传/删除等写操作不自动重试，
 * 避免重复上传与误删；参数统一经 guard 校验，异常统一归一为 CloudBaseSdkError。
 * 关键约束：上传前执行路径/MIME/扩展名/大小校验；签名有效期钳制；
 * getTempFileURL 采用官方 { fileList: [{ fileID, maxAge }] } 形态；桶级能力走 storage.from(bucket)。
 */
import { StorageBucket } from './bucket'
import {
    resolveUploadMeta,
    sanitizePresignExpiry,
    validateExtension,
    validateUploadParams,
    validateUploadPath,
} from './guard'
import type { CloudBaseApp } from '../../core'
import type {
    PublicUrlResult,
    SignedUploadUrlResult,
    SignedUrlResult,
    StorageDeleteItem,
    StorageDeleteResult,
    StorageSecurityConfig,
    TempUrlItem,
    TempUrlRequestItem,
    TempUrlResult,
    UploadOptions,
    UploadResult,
} from '../../types'
import { CloudBaseSdkError, invokeMethod, isRecord, readNumber, readString, withRetry } from '../../core'

/** 底层存储实例类型（由 SDK 推导） */
type SdkStorage = CloudBaseApp['raw']['storage']

/** 归一临时链接请求项：兼容 string 与官方 { fileID, maxAge } 两种写法 */
function toTempUrlRequest(item: string | TempUrlRequestItem, defaultExpiry: number): Record<string, unknown> {
    if (typeof item === 'string') {
        if (item.trim().length === 0) {
            throw new CloudBaseSdkError('STORAGE_INVALID_PATH', 'storage', 'fileID 不能为空')
        }
        return { fileID: item, maxAge: defaultExpiry }
    }
    if (item.fileID.trim().length === 0) {
        throw new CloudBaseSdkError('STORAGE_INVALID_PATH', 'storage', 'fileID 不能为空')
    }
    return { fileID: item.fileID, maxAge: item.maxAge ?? defaultExpiry }
}

/** 归一临时链接条目：兼容 tempFileURL 与官方 download_url */
function toTempUrlItem(raw: unknown): TempUrlItem | null {
    if (!isRecord(raw)) return null
    const fileID = readString(raw, 'fileID') ?? readString(raw, 'fileId')
    if (fileID === undefined) return null
    const tempFileURL = readString(raw, 'tempFileURL') ?? readString(raw, 'download_url')
    const status = readNumber(raw, 'status')
    const code = readString(raw, 'code')
    const message = readString(raw, 'message')
    return {
        fileID,
        ...(tempFileURL === undefined ? {} : { tempFileURL }),
        ...(status === undefined ? {} : { status }),
        ...(code === undefined ? {} : { code }),
        ...(message === undefined ? {} : { message }),
    }
}

/** 归一删除结果条目 */
function toDeleteItem(raw: unknown): StorageDeleteItem | null {
    if (!isRecord(raw)) return null
    const fileID = readString(raw, 'fileID') ?? readString(raw, 'fileId')
    if (fileID === undefined) return null
    return {
        fileID,
        ...(readString(raw, 'code') === undefined ? {} : { code: readString(raw, 'code') }),
        ...(readString(raw, 'message') === undefined ? {} : { message: readString(raw, 'message') }),
    }
}

/** 云存储服务门面 */
export class StorageService {
    private readonly app: CloudBaseApp
    private security: StorageSecurityConfig | null = null
    // 默认抛出真实错误码：静默返回 undefined 会让上层只能看到「结果无效」，丢失原始原因
    private throwOnErrorEnabled = true

    constructor(app: CloudBaseApp) {
        this.app = app
    }

    /** 获取底层 storage 实例 */
    private get storage(): SdkStorage {
        return this.app.raw.storage
    }

    /** 错误抛出开关：默认抛真实错误；传 false 时由调用方自行检查返回结果 */
    throwOnError(enabled = true): this {
        this.throwOnErrorEnabled = enabled
        return this
    }

    /** 配置上传安全白名单；传 null 清除配置 */
    configureSecurity(config: StorageSecurityConfig | null): this {
        this.security = config
        return this
    }

    /**
     * 安全调用 storage 方法。
     * @param method 底层方法名
     * @param args 方法参数
     * @param options.retry 是否重试，默认 false；仅只读操作应开启
     */
    private async invoke<T>(method: string, args: unknown[], options?: { retry?: boolean }): Promise<T> {
        const target: Record<string, unknown> = isRecord(this.storage) ? this.storage : {}
        const call = (): Promise<unknown> => Promise.resolve(invokeMethod(target, method, args, {
            code: 'STORAGE_METHOD_NOT_SUPPORTED',
            category: 'storage',
        }))
        try {
            const result: unknown = options?.retry === true ? await withRetry(call) : await call()
            if (this.throwOnErrorEnabled && isRecord(result) && isRecord(result['error'])) {
                throw CloudBaseSdkError.from(result['error'])
            }
            // 官方 v3 返回 { data, error }，此处统一解包为 data；直接返回结果时原样透传
            return (isRecord(result) && 'data' in result ? result['data'] : result) as T
        } catch (error) {
            if (CloudBaseSdkError.is(error)) throw error
            throw CloudBaseSdkError.from(error)
        }
    }

    /**
     * 上传文件到云端。
     * @param options cloudPath 与 filePath（或兼容别名 fileBody）
     * @returns fileID 与状态码
     * @throws CloudBaseSdkError 参数非法或结果缺少 fileID 时抛出
     */
    async upload(options: UploadOptions): Promise<UploadResult> {
        const body = options.filePath ?? options.fileBody
        if (body === undefined) {
            throw new CloudBaseSdkError('STORAGE_INVALID_PATH', 'storage', '必须提供 filePath 或 fileBody')
        }
        const meta = resolveUploadMeta(body, options)
        validateUploadParams(options.cloudPath, meta.mimeType, meta.size, this.security ?? undefined)
        const result: unknown = await this.invoke<unknown>('uploadFile', [{
            cloudPath: options.cloudPath,
            filePath: body,
            ...(options.headers ? { headers: options.headers } : {}),
            ...(options.onUploadProgress ? { onUploadProgress: options.onUploadProgress } : {}),
        }])
        if (isRecord(result) && typeof result['fileID'] === 'string') {
            return { fileID: result['fileID'], statusCode: readNumber(result, 'statusCode') }
        }
        throw new CloudBaseSdkError('UPLOAD_RESULT_INVALID', 'storage', '上传结果缺少 fileID')
    }

    /** 用签名 URL 直传文件（网关直连，不自动重试） */
    async uploadToSignedUrl(signedUrl: string, filePath: UploadOptions['filePath']): Promise<void> {
        if (signedUrl.trim().length === 0) {
            throw new CloudBaseSdkError('STORAGE_INVALID_PATH', 'storage', '签名地址不能为空')
        }
        if (filePath === undefined) {
            throw new CloudBaseSdkError('STORAGE_INVALID_PATH', 'storage', '必须提供待上传内容')
        }
        await this.invoke<unknown>('uploadToSignedUrl', [{ signedUrl, filePath }])
    }

    /**
     * 下载文件到本地临时路径。
     * @param fileId 云端文件 ID
     */
    async download(fileId: string): Promise<string> {
        const result: unknown = await this.invoke<unknown>('downloadFile', [{ fileID: fileId }], { retry: true })
        if (isRecord(result) && typeof result['tempFilePath'] === 'string') return result['tempFilePath']
        throw new CloudBaseSdkError('DOWNLOAD_RESULT_INVALID', 'storage', '下载结果缺少 tempFilePath')
    }

    /**
     * 批量获取临时访问链接。
     * @param fileList 文件 ID 数组，或官方 { fileID, maxAge } 形态数组
     * @param expires 统一有效期秒数（仅 string 形态生效）
     */
    async getTempFileUrls(
        fileList: ReadonlyArray<string | TempUrlRequestItem>,
        expires?: number,
    ): Promise<TempUrlResult> {
        if (fileList.length === 0) return { fileList: [] }
        const seconds = sanitizePresignExpiry(expires, this.security?.maxSignedExpiry)
        const result: unknown = await this.invoke<unknown>('getTempFileURL', [{
            fileList: fileList.map((item) => toTempUrlRequest(item, seconds)),
        }], { retry: true })
        if (isRecord(result) && Array.isArray(result['fileList'])) {
            const items: TempUrlItem[] = []
            for (const item of result['fileList']) {
                const normalized = toTempUrlItem(item)
                if (normalized !== null) items.push(normalized)
            }
            return { fileList: items }
        }
        return { fileList: [] }
    }

    /**
     * 删除云端文件（不自动重试）。
     * @param fileIds 文件 ID 列表
     * @returns 逐项删除结果，需检查每项的 code 判断是否成功
     */
    async remove(fileIds: string[]): Promise<StorageDeleteResult> {
        if (fileIds.length === 0) {
            throw new CloudBaseSdkError('STORAGE_INVALID_PATH', 'storage', 'fileIds 不能为空')
        }
        const result: unknown = await this.invoke<unknown>('deleteFile', [{ fileList: fileIds }])
        if (isRecord(result) && Array.isArray(result['fileList'])) {
            const items: StorageDeleteItem[] = []
            for (const item of result['fileList']) {
                const normalized = toDeleteItem(item)
                if (normalized !== null) items.push(normalized)
            }
            return { fileList: items }
        }
        return { fileList: fileIds.map((fileID) => ({ fileID })) }
    }

    /** 创建签名访问链接 */
    async createSignedUrl(fileId: string, expires?: number): Promise<SignedUrlResult> {
        const seconds = sanitizePresignExpiry(expires, this.security?.maxSignedExpiry)
        const result: unknown = await this.invoke<unknown>('createSignedUrl', [fileId, seconds], { retry: true })
        if (isRecord(result) && typeof result['signedUrl'] === 'string') {
            return { signedUrl: result['signedUrl'], expiresAt: readNumber(result, 'expiresAt') }
        }
        throw new CloudBaseSdkError('SIGNED_URL_INVALID', 'storage', '签名链接结果无效')
    }

    /** 创建签名上传链接（含 token 与 cosFileId） */
    async createSignedUploadUrl(cloudPath: string, expires?: number): Promise<SignedUploadUrlResult> {
        // 签名链接不携带文件内容，只校验路径与扩展名，不做 MIME/大小校验
        validateUploadPath(cloudPath)
        validateExtension(cloudPath, this.security ?? undefined)
        const seconds = sanitizePresignExpiry(expires, this.security?.maxSignedExpiry)
        const result: unknown = await this.invoke<unknown>('createSignedUploadUrl', [cloudPath, seconds], { retry: true })
        if (isRecord(result) && typeof result['url'] === 'string') {
            return {
                url: result['url'],
                token: readString(result, 'token'),
                authorization: readString(result, 'authorization'),
                cosFileId: readString(result, 'cosFileId'),
                downloadUrl: readString(result, 'downloadUrl'),
            }
        }
        throw new CloudBaseSdkError('SIGNED_UPLOAD_URL_INVALID', 'storage', '签名上传链接结果无效')
    }

    /** 获取公网访问链接（公开桶直链） */
    async getPublicUrl(fileId: string): Promise<PublicUrlResult> {
        const result: unknown = await this.invoke<unknown>('getPublicUrl', [fileId], { retry: true })
        const url = isRecord(result) ? result['publicUrl'] : result
        if (typeof url === 'string') return { publicUrl: url }
        throw new CloudBaseSdkError('PUBLIC_URL_INVALID', 'storage', '公网链接结果无效')
    }

    /** 查询文件元信息（只读，自动重试） */
    async info(fileId: string): Promise<Record<string, unknown>> {
        const result: unknown = await this.invoke<unknown>('getFileInfo', [fileId], { retry: true })
        return isRecord(result) ? result : {}
    }

    /**
     * 获取桶级操作句柄：对应官方 PG 模式 storage.from(bucket)。
     * @param name 桶名，必须是环境内已存在的存储桶
     */
    bucket(name: string): StorageBucket {
        return new StorageBucket(this.app, name, this.security)
    }
}
