/**
 * 云存储安全校验：上传路径白名单、MIME/扩展名/大小限制与预签名有效期钳制。
 * 复用约定：纯函数，由存储服务在上传与签名前调用，也可独立用于入参预校验；
 * 失败统一抛 CloudBaseSdkError（STORAGE_* 错误码），与上层异常处理口径一致。
 * 关键约束：拒绝路径穿越、绝对路径与非法扩展名；预签名有效期默认 5 分钟、上限 15 分钟；
 * 路径必须包含文件名（官方 uploadFile 要求 cloudPath 指向具体对象而非目录）。
 */
import type { BlobLike, FileBody, StorageSecurityConfig, UploadOptions } from '../../types'
import { CloudBaseSdkError, isRecord } from '../../core'

/** 默认签名有效期（秒） */
const DEFAULT_EXPIRY = 300
/** 签名有效期上限（秒） */
const MAX_EXPIRY = 900

/** 判断是否为浏览器 File/Blob 结构（有 size，且不是本地路径对象） */
function isBlobLike(value: unknown): value is BlobLike {
    return isRecord(value) && typeof value['size'] === 'number' && !('filePath' in value)
}

/** 推断文件大小：显式值优先，其次按内容类型推断，无法推断返回 0 */
function inferSize(body: FileBody | undefined): number {
    if (body === undefined) return 0
    if (typeof body === 'string') return Buffer.byteLength(body)
    if (body instanceof Uint8Array) return body.byteLength
    if (isBlobLike(body)) return body.size
    return 0
}

/** 推断 MIME 类型：文本按 text/plain，浏览器 Blob 取其 type，其余无法推断 */
function inferMimeType(body: FileBody | undefined): string | undefined {
    if (typeof body === 'string') return 'text/plain'
    if (isBlobLike(body) && typeof body.type === 'string' && body.type.length > 0) return body.type
    return undefined
}

/**
 * 从上传内容推断 MIME 与大小，显式传入值优先。
 * @param body 上传内容（filePath 与 fileBody 归一后的值）
 * @param options 可选的显式 mimeType/size
 * @returns 推断结果；无法推断的二进制内容 MIME 为 undefined
 */
export function resolveUploadMeta(
    body: FileBody | undefined,
    options?: Pick<UploadOptions, 'mimeType' | 'size'>,
): { mimeType: string | undefined; size: number } {
    return {
        size: options?.size ?? inferSize(body),
        mimeType: options?.mimeType ?? inferMimeType(body),
    }
}

/**
 * 校验上传路径：非空、含文件名、无穿越符、非绝对路径。
 * @param path 云端目标路径
 * @throws CloudBaseSdkError 路径非法时抛出 STORAGE_INVALID_PATH
 */
export function validateUploadPath(path: string): void {
    if (path.trim().length === 0) {
        throw new CloudBaseSdkError('STORAGE_INVALID_PATH', 'storage', '上传路径不能为空')
    }
    if (path.includes('..') || path.includes('\0') || path.includes('\\')) {
        throw new CloudBaseSdkError('STORAGE_INVALID_PATH', 'storage', `上传路径包含非法字符: ${path}`)
    }
    if (path.startsWith('/') || path.startsWith('~') || path.startsWith('.')) {
        throw new CloudBaseSdkError('STORAGE_INVALID_PATH', 'storage', `上传路径格式非法: ${path}`)
    }
    if (path.endsWith('/')) {
        throw new CloudBaseSdkError('STORAGE_INVALID_PATH', 'storage', '上传路径必须包含文件名，不能以 / 结尾')
    }
}

/**
 * 校验文件 MIME 类型是否在白名单内。
 * @throws CloudBaseSdkError 类型缺失或不在白名单时抛出 STORAGE_MIME_NOT_ALLOWED
 */
export function validateMimeType(mimeType: string | undefined, config?: StorageSecurityConfig): void {
    const allowed = config?.allowedMimeTypes
    if (!allowed || allowed.length === 0) return
    if (!mimeType) {
        throw new CloudBaseSdkError('STORAGE_MIME_NOT_ALLOWED', 'storage', '已配置 MIME 白名单，必须提供文件 MIME 类型')
    }
    if (!allowed.includes(mimeType)) {
        throw new CloudBaseSdkError('STORAGE_MIME_NOT_ALLOWED', 'storage', `不允许的 MIME 类型: ${mimeType}`)
    }
}

/**
 * 校验文件扩展名是否在白名单内。
 * @throws CloudBaseSdkError 扩展名不在白名单时抛出 STORAGE_EXTENSION_NOT_ALLOWED
 */
export function validateExtension(path: string, config?: StorageSecurityConfig): void {
    const allowed = config?.allowedExtensions
    if (!allowed || allowed.length === 0) return
    const dot = path.lastIndexOf('.')
    const ext = dot === -1 ? '' : path.slice(dot + 1).toLowerCase()
    if (!allowed.some((item) => item.replace(/^\./, '').toLowerCase() === ext)) {
        throw new CloudBaseSdkError('STORAGE_EXTENSION_NOT_ALLOWED', 'storage', `不允许的文件扩展名: ${ext}`)
    }
}

/**
 * 校验文件大小是否超限。
 * @throws CloudBaseSdkError 超限时抛出 STORAGE_FILE_TOO_LARGE
 */
export function validateFileSize(size: number, config?: StorageSecurityConfig): void {
    if (!Number.isFinite(size)) {
        throw new CloudBaseSdkError('STORAGE_FILE_SIZE_INVALID', 'storage', '文件大小必须是有限数值')
    }
    const max = config?.maxFileSize
    if (max !== undefined && size > max) {
        throw new CloudBaseSdkError('STORAGE_FILE_TOO_LARGE', 'storage', `文件大小 ${size} 超过上限 ${max}`)
    }
}

/** 校验上传全部参数 */
export function validateUploadParams(
    path: string,
    mimeType: string | undefined,
    size: number,
    config?: StorageSecurityConfig,
): void {
    validateUploadPath(path)
    validateMimeType(mimeType, config)
    validateExtension(path, config)
    validateFileSize(size, config)
}

/**
 * 钳制预签名有效期。
 * @param expiry 期望秒数，缺省 300
 * @param maxExpiry 上限秒数，缺省 900
 * @returns 钳制后的有效期
 */
export function sanitizePresignExpiry(expiry?: number, maxExpiry?: number): number {
    const upper = maxExpiry ?? MAX_EXPIRY
    if (expiry === undefined || Number.isNaN(expiry) || expiry <= 0) return DEFAULT_EXPIRY
    return Math.min(expiry, upper)
}
