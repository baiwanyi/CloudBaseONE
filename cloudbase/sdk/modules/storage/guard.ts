/**
 * 云存储安全校验：上传路径白名单、MIME/扩展名/大小限制与预签名有效期钳制。
 * 复用约定：纯函数，由存储服务在上传与签名前调用，也可独立用于入参预校验。
 * 关键约束：拒绝路径穿越、绝对路径与非法扩展名；预签名有效期默认 5 分钟、上限 15 分钟。
 */
import type { FileBody, StorageSecurityConfig, UploadOptions } from '../../types'

/**
 * 从文件内容推断 MIME 与大小，显式传入值优先。
 * @param body 上传内容
 * @param options 可选的显式 mimeType/size
 * @returns 推断结果；无法推断的二进制内容 MIME 为 undefined
 */
export function resolveUploadMeta(
    body: FileBody,
    options?: Pick<UploadOptions, 'mimeType' | 'size'>,
): { mimeType: string | undefined; size: number } {
    const size = options?.size ?? (typeof body === 'string' ? Buffer.byteLength(body) : body instanceof Uint8Array ? body.byteLength : 0)
    const mimeType = options?.mimeType ?? (typeof body === 'string' ? 'text/plain' : undefined)
    return { mimeType, size }
}

/** 默认签名有效期（秒） */
const DEFAULT_EXPIRY = 300
/** 签名有效期上限（秒） */
const MAX_EXPIRY = 900

/** 校验上传路径：非空、无穿越符、非绝对路径 */
export function validateUploadPath(path: string): void {
    if (!path) throw new Error('上传路径不能为空')
    if (path.includes('..') || path.includes('\0') || path.includes('\\')) {
        throw new Error(`上传路径包含非法字符: ${path}`)
    }
    if (path.startsWith('/') || path.startsWith('~') || path.startsWith('.')) {
        throw new Error(`上传路径格式非法: ${path}`)
    }
}

/** 校验文件 MIME 类型是否在白名单内 */
export function validateMimeType(mimeType: string | undefined, config?: StorageSecurityConfig): void {
    const allowed = config?.allowedMimeTypes
    if (!allowed || allowed.length === 0) return
    if (!mimeType) throw new Error('已配置 MIME 白名单，必须提供文件 MIME 类型')
    if (!allowed.includes(mimeType)) {
        throw new Error(`不允许的 MIME 类型: ${mimeType}`)
    }
}

/** 校验文件扩展名是否在白名单内 */
export function validateExtension(path: string, config?: StorageSecurityConfig): void {
    const allowed = config?.allowedExtensions
    if (!allowed || allowed.length === 0) return
    const dot = path.lastIndexOf('.')
    const ext = dot === -1 ? '' : path.slice(dot + 1).toLowerCase()
    if (!allowed.some((item) => item.replace(/^\./, '').toLowerCase() === ext)) {
        throw new Error(`不允许的文件扩展名: ${ext}`)
    }
}

/** 校验文件大小是否超限 */
export function validateFileSize(size: number, config?: StorageSecurityConfig): void {
    const max = config?.maxFileSize
    if (max !== undefined && size > max) {
        throw new Error(`文件大小 ${size} 超过上限 ${max}`)
    }
}

/** 校验上传全部参数 */
export function validateUploadParams(path: string, mimeType: string | undefined, size: number, config?: StorageSecurityConfig): void {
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
