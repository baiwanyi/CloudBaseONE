/**
 * 云存储服务门面：统一上传、显示、删除流程，内置校验、权限判定与结果归一。
 * 复用约定：路径与大小校验复用 adapters/storage 的规则；错误经 CloudBaseSdkError 归一；
 * 图片样式由 style.ts 编译，base64 由 base64.ts 解码校验。
 * 关键约束：【安全设计说明】前端权限判定仅提升体验，真正访问控制必须由云存储安全规则或服务端兜底。
 */
import { parseBase64Image, isBase64ImageInput } from './base64'
import { resolveStorageConfig } from './config'
import { collectTempUrls, normalizeRemoveResult } from './result'
import { applyImageStyle } from './style'
import type { CloudBaseApp } from '../../core'
import type { BlobLike } from '../../types'
import type { ResolvedStorageConfig } from './config'
import type {
    Base64ImageInput,
    StorageDisplayOptions,
    StorageRemoveOptions,
    StorageRemoveResult,
    StorageServiceConfig,
    StorageUploadBody,
    StorageUploadOptions,
    StorageUploadResult,
} from './types'
import { validateUploadPolicy, validatePresignExpiry } from '../../adapters/storage'
import { CloudBaseSdkError, isRecord, readString } from '../../core'

/** fileID 最小格式：cloud:// 开头且含路径 */
const FILE_ID_PATTERN = /^cloud:\/\/[A-Za-z0-9._-]+\/.+/u

/** 云存储服务 */
export class StorageService {
    private readonly app: CloudBaseApp
    private readonly config: ResolvedStorageConfig

    constructor(app: CloudBaseApp, config: StorageServiceConfig = {}) {
        this.app = app
        this.config = resolveStorageConfig(config)
    }

    /** 校验登录态：默认要求会话存在，可通过选项覆盖 */
    private async assertAuth(requireAuth?: boolean): Promise<void> {
        const isRequired = requireAuth ?? this.config.requireAuth
        if (!isRequired) return
        const res = await this.app.getAuth().getSession()
        if (res.error != null || res.data.session === null || res.data.session === undefined) {
            throw new CloudBaseSdkError(this.config.authErrorCode, 'permission', '需要登录后才能操作云存储')
        }
    }

    /** 生成云端文件名：时间戳 + 随机后缀 + 扩展名 */
    private buildCloudPath(mimeType: string, customPath?: string): string {
        if (customPath !== undefined) return customPath
        const extension = mimeType.split('/')[1]?.replace(/[^A-Za-z0-9]/gu, '') ?? 'bin'
        const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
        return `${this.config.pathPrefix}/${suffix}.${extension}`
    }

    /** 把 base64 输入解码为字节并校验头部与魔数 */
    private resolveBase64Body(body: Base64ImageInput): { bytes: Uint8Array; mimeType: string; size: number } {
        const parsed = parseBase64Image(body, {
            allowedMimeTypes: this.config.allowedMimeTypes,
            maxBytes: this.config.maxFileSize,
        })
        return { bytes: parsed.bytes, mimeType: parsed.mimeType, size: parsed.bytes.byteLength }
    }

    /** 上传内容：校验后调用官方 uploadFile */
    async upload(body: StorageUploadBody, options: StorageUploadOptions = {}): Promise<StorageUploadResult> {
        await this.assertAuth(options.requireAuth)
        let content: Uint8Array | BlobLike | string
        let mimeType = options.mimeType ?? ''
        let size: number | undefined
        if (isBase64ImageInput(body)) {
            const parsed = this.resolveBase64Body(body)
            content = parsed.bytes
            mimeType = parsed.mimeType
            size = parsed.size
        } else {
            content = body
        }
        const cloudPath = this.buildCloudPath(mimeType, options.cloudPath)
        validateUploadPolicy(
            {
                cloudPath,
                filePath: content,
                mimeType: mimeType || undefined,
                size,
            },
            {
                allowedMimeTypes: [...this.config.allowedMimeTypes],
                maxFileSize: this.config.maxFileSize,
            },
        )
        const result = await this.app.raw.uploadFile({
            cloudPath,
            filePath: content,
            onUploadProgress: options.onUploadProgress,
        })
        const resolvedSize = size ?? (
            typeof content === 'string'
                ? new TextEncoder().encode(content).byteLength
                : content instanceof Uint8Array
                    ? content.byteLength
                    : content.size
        )
        return { fileID: result.fileID, cloudPath, size: resolvedSize, mimeType }
    }

    /** 显示：取临时链接并附加图片样式 */
    async display(fileID: string, options: StorageDisplayOptions = {}): Promise<string> {
        const [url] = await this.displayBatch([fileID], options)
        return url ?? ''
    }

    /** 批量显示：单次官方调用取链接，逐项套用样式 */
    async displayBatch(fileIDs: readonly string[], options: StorageDisplayOptions = {}): Promise<string[]> {
        if (fileIDs.length === 0) return []
        fileIDs.forEach((id) => this.assertFileId(id))
        await this.assertAuth(options.requireAuth)
        const expiry = validatePresignExpiry(options.expiresIn ?? 300, this.config.maxExpiry)
        const result = await this.app.raw.getTempFileURL({
            fileList: fileIDs.map((fileID) => ({ fileID, maxAge: expiry })),
        })
        const urls = collectTempUrls(result.fileList)
        return fileIDs.map((fileID) => {
            const url = urls.get(fileID)
            if (url === undefined) {
                throw new CloudBaseSdkError('STORAGE_URL_UNAVAILABLE', 'storage', `无法获取文件 ${fileID} 的临时访问链接`)
            }
            return options.style === undefined ? url : applyImageStyle(url, options.style)
        })
    }

    /** 删除文件：校验 ID 后调用官方 deleteFile 并逐项归一结果 */
    async remove(fileIDs: readonly string[], options: StorageRemoveOptions = {}): Promise<StorageRemoveResult> {
        if (fileIDs.length === 0) return { items: [], succeeded: 0, failed: 0 }
        await this.assertAuth(options.requireAuth)
        fileIDs.forEach((id) => this.assertFileId(id))
        const result = await this.app.raw.deleteFile({ fileList: [...fileIDs] })
        return normalizeRemoveResult(fileIDs, result)
    }

    /** 校验 fileID 格式 */
    private assertFileId(fileID: string): void {
        if (typeof fileID !== 'string' || !FILE_ID_PATTERN.test(fileID)) {
            throw new CloudBaseSdkError('STORAGE_INVALID_FILE_ID', 'storage', `无效的文件 ID: ${String(fileID)}`)
        }
    }
}

/** 从未知对象读取 fileID 的便捷守卫，供消费端处理官方结果 */
export function readFileID(value: unknown): string | undefined {
    if (!isRecord(value)) return undefined
    return readString(value, 'fileID')
}
