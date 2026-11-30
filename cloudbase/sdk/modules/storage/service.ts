/**
 * CloudBase 云存储服务：上传/下载/删除/签名链接与公网链接，含安全配置与结果归一。
 * 复用约定：storage 实例由 CloudBaseApp 提供，所有调用经 withRetry 包装。
 * 关键约束：上传前执行路径/MIME/扩展名/大小校验；签名有效期钳制；响应按白名单字段返回。
 */
import { resolveUploadMeta, sanitizePresignExpiry, validateUploadParams } from './guard'
import type { CloudBaseApp } from '../../core'
import type {
    PublicUrlResult,
    SignedUploadUrlResult,
    SignedUrlResult,
    StorageSecurityConfig,
    TempUrlResult,
    UploadOptions,
    UploadResult,
} from '../../types'
import { CloudBaseSdkError, invokeMethod, isRecord, readNumber, readString, withRetry } from '../../core'

/** 底层存储实例类型（由 SDK 推导） */
type SdkStorage = CloudBaseApp['raw']['storage']

/** 云存储服务门面 */
export class StorageService {
    private readonly app: CloudBaseApp
    private security: StorageSecurityConfig | null = null
    private throwOnErrorEnabled = false

    constructor(app: CloudBaseApp) {
        this.app = app
    }

    /** 获取底层 storage 实例 */
    private get storage(): SdkStorage {
        return this.app.raw.storage
    }

    /** 启用/关闭错误抛出模式（默认返回归一化错误结果） */
    throwOnError(enabled = true): this {
        this.throwOnErrorEnabled = enabled
        return this
    }

    /** 配置上传安全白名单；传 null 清除配置 */
    configureSecurity(config: StorageSecurityConfig | null): this {
        this.security = config
        return this
    }

    /** 安全调用 storage 方法：校验存在性、统一重试与错误策略 */
    private async invoke<T>(method: string, ...args: unknown[]): Promise<T> {
        const target: Record<string, unknown> = isRecord(this.storage) ? this.storage : {}
        try {
            const result: unknown = await withRetry(() => Promise.resolve(invokeMethod(target, method, args, {
                code: 'STORAGE_METHOD_NOT_SUPPORTED',
                category: 'storage',
            })))
            if (this.throwOnErrorEnabled && isRecord(result)) {
                const error = result['error']
                if (isRecord(error)) throw CloudBaseSdkError.from(error)
            }
            return result as T
        } catch (error) {
            if (CloudBaseSdkError.is(error)) throw error
            throw CloudBaseSdkError.from(error)
        }
    }

    /** 上传文件到云端 */
    async upload(options: UploadOptions): Promise<UploadResult> {
        const meta = resolveUploadMeta(options.fileBody, options)
        validateUploadParams(options.cloudPath, meta.mimeType, meta.size, this.security ?? undefined)
        const result: unknown = await this.invoke<unknown>('uploadFile', {
            cloudPath: options.cloudPath,
            fileBody: options.fileBody,
            ...(options.headers ? { headers: options.headers } : {}),
        })
        if (isRecord(result) && typeof result['fileID'] === 'string') {
            return { fileID: result['fileID'], statusCode: readNumber(result, 'statusCode') }
        }
        throw new CloudBaseSdkError('UPLOAD_RESULT_INVALID', 'storage', '上传结果缺少 fileID')
    }

    /** 用签名 URL 直传文件（网关直连） */
    async uploadToSignedUrl(signedUrl: string, fileBody: UploadOptions['fileBody']): Promise<void> {
        await this.invoke<unknown>('uploadToSignedUrl', { signedUrl, fileBody })
    }

    /** 下载文件到本地临时路径 */
    async download(fileId: string): Promise<string> {
        const result: unknown = await this.invoke<unknown>('downloadFile', { fileID: fileId })
        if (isRecord(result) && typeof result['tempFilePath'] === 'string') return result['tempFilePath']
        throw new CloudBaseSdkError('DOWNLOAD_RESULT_INVALID', 'storage', '下载结果缺少 tempFilePath')
    }

    /** 批量获取临时访问链接 */
    async getTempFileUrls(fileIds: string[], expires?: number): Promise<TempUrlResult> {
        const seconds = sanitizePresignExpiry(expires, this.security?.maxSignedExpiry)
        const result: unknown = await this.invoke<unknown>('getTempFileURL', { fileList: fileIds, expires: seconds })
        if (isRecord(result) && Array.isArray(result['fileList'])) {
            return { fileList: result['fileList'].filter(isRecord) as TempUrlResult['fileList'] }
        }
        return { fileList: [] }
    }

    /** 删除云端文件 */
    async remove(fileIds: string[]): Promise<void> {
        await this.invoke<unknown>('deleteFile', { fileList: fileIds })
    }

    /** 创建签名访问链接 */
    async createSignedUrl(fileId: string, expires?: number): Promise<SignedUrlResult> {
        const seconds = sanitizePresignExpiry(expires, this.security?.maxSignedExpiry)
        const result: unknown = await this.invoke<unknown>('createSignedUrl', fileId, seconds)
        if (isRecord(result) && typeof result['signedUrl'] === 'string') {
            return { signedUrl: result['signedUrl'], expiresAt: readNumber(result, 'expiresAt') }
        }
        throw new CloudBaseSdkError('SIGNED_URL_INVALID', 'storage', '签名链接结果无效')
    }

    /** 创建签名上传链接（含 token 与 cosFileId） */
    async createSignedUploadUrl(cloudPath: string, expires?: number): Promise<SignedUploadUrlResult> {
        validateUploadParams(cloudPath, undefined, 0, this.security ?? undefined)
        const seconds = sanitizePresignExpiry(expires, this.security?.maxSignedExpiry)
        const result: unknown = await this.invoke<unknown>('createSignedUploadUrl', cloudPath, seconds)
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

    /** 获取公网访问链接 */
    async getPublicUrl(fileId: string): Promise<PublicUrlResult> {
        const result: unknown = await this.invoke<unknown>('getPublicUrl', fileId)
        const url = isRecord(result) ? result['publicUrl'] : result
        if (typeof url === 'string') return { publicUrl: url }
        throw new CloudBaseSdkError('PUBLIC_URL_INVALID', 'storage', '公网链接结果无效')
    }

    /** 查询文件元信息 */
    async info(fileId: string): Promise<Record<string, unknown>> {
        const result: unknown = await this.invoke<unknown>('getFileInfo', fileId)
        return isRecord(result) ? result : {}
    }
}

