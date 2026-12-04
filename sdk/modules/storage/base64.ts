/**
 * base64 内容校验：解析 data URL、校验头部格式、MIME 与文件魔数一致性。
 * 复用约定：解码统一使用 atob 生成 Uint8Array，不依赖 Node Buffer；错误统一抛 CloudBaseSdkError。
 * 关键约束：【安全设计说明】魔数校验只验证文件类型声明的一致性，不替代内容安全扫描；服务端安全规则仍为最终边界。
 */
import type { Base64ImageInput } from './types'
import { CloudBaseSdkError, isRecord } from '../../core'

/** 解析结果：MIME 与解码后的字节 */
export interface ParsedBase64Image {
    mimeType: string
    bytes: Uint8Array
}

/** 常见图片魔数：与声明 MIME 比对，防止伪造扩展名 */
const MAGIC_SIGNATURES: ReadonlyArray<{ mimeType: string; offset: number; bytes: readonly number[] }> = [
    { mimeType: 'image/png', offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
    { mimeType: 'image/jpeg', offset: 0, bytes: [0xff, 0xd8, 0xff] },
    { mimeType: 'image/gif', offset: 0, bytes: [0x47, 0x49, 0x46, 0x38] },
    { mimeType: 'image/bmp', offset: 0, bytes: [0x42, 0x4d] },
]

/** WebP 完整签名：RIFF 头 + 偏移 8 的 WEBP 标记 */
const WEBP_SIGNATURE = { riff: [0x52, 0x49, 0x46, 0x46], webp: [0x57, 0x45, 0x42, 0x50] } as const

/** data URL 正则：仅在字符串开头匹配 */
const DATA_URL_PATTERN = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?(;base64)?,([\s\S]*)$/iu

/** base64 字符与填充校验 */
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u

/** 判断输入是否为 base64 图片对象 */
export function isBase64ImageInput(value: unknown): value is Base64ImageInput {
    return isRecord(value) && typeof value['base64'] === 'string'
}

/** 检查指定偏移处是否匹配给定字节序列 */
function matchesAt(bytes: Uint8Array, offset: number, signature: readonly number[]): boolean {
    if (bytes.length < offset + signature.length) return false
    return signature.every((byte, index) => bytes[offset + index] === byte)
}

/** 按魔数推断图片 MIME，无法识别返回 undefined */
export function detectImageMime(bytes: Uint8Array): string | undefined {
    for (const signature of MAGIC_SIGNATURES) {
        if (matchesAt(bytes, signature.offset, signature.bytes)) return signature.mimeType
    }
    if (matchesAt(bytes, 0, WEBP_SIGNATURE.riff) && matchesAt(bytes, 8, WEBP_SIGNATURE.webp)) {
        return 'image/webp'
    }
    return undefined
}

/** 解析并校验 base64 字符串头部与 payload，返回声明 MIME 与规范化 payload */
function parseBase64Payload(
    base64: string,
    mimeType: string | undefined,
    options?: { allowedMimeTypes?: readonly string[]; maxBytes?: number },
): { declaredMime: string; payload: string } {
    const trimmed = base64.trim()
    const match = DATA_URL_PATTERN.exec(trimmed)
    const isDataUrl = match !== null
    const declaredMime = (isDataUrl ? match[1] ?? mimeType : mimeType)?.toLowerCase() ?? ''
    if (declaredMime === '' || !declaredMime.startsWith('image/')) {
        throw new CloudBaseSdkError('STORAGE_BASE64_INVALID', 'storage', 'base64 图片缺少合法的 image MIME 头')
    }
    if (isDataUrl && match[2] !== ';base64') {
        throw new CloudBaseSdkError('STORAGE_BASE64_INVALID', 'storage', 'base64 图片必须使用 ;base64 标记')
    }
    const rawPayload = isDataUrl ? match[3] ?? '' : trimmed
    const payload = rawPayload.replace(/\s+/gu, '')
    if (payload.length === 0 || !BASE64_PATTERN.test(payload)) {
        throw new CloudBaseSdkError('STORAGE_BASE64_INVALID', 'storage', 'base64 内容包含非法字符')
    }
    const maxBytes = options?.maxBytes
    const estimatedBytes = Math.floor(payload.replace(/=+$/u, '').length * 3 / 4)
    if (maxBytes !== undefined && Number.isFinite(maxBytes) && estimatedBytes > maxBytes) {
        throw new CloudBaseSdkError('STORAGE_FILE_TOO_LARGE', 'storage', 'base64 图片超过大小上限')
    }
    const allowed = options?.allowedMimeTypes
    if (allowed !== undefined && allowed.length > 0
        && !allowed.some((item) => item.trim().toLowerCase() === declaredMime)) {
        throw new CloudBaseSdkError('STORAGE_MIME_NOT_ALLOWED', 'storage', `不允许的 MIME 类型: ${declaredMime}`)
    }
    return { declaredMime, payload }
}

/** 校验并解码 base64 图片：头部格式、MIME 白名单、魔数一致性、大小上限 */
export function parseBase64Image(
    input: Base64ImageInput,
    options?: { allowedMimeTypes?: readonly string[]; maxBytes?: number },
): ParsedBase64Image {
    const { declaredMime, payload } = parseBase64Payload(input.base64, input.mimeType, options)
    let binary: string
    try {
        binary = atob(payload)
    } catch {
        throw new CloudBaseSdkError('STORAGE_BASE64_INVALID', 'storage', 'base64 内容解码失败')
    }
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index)
    }
    const detected = detectImageMime(bytes)
    if (detected === undefined) {
        throw new CloudBaseSdkError('STORAGE_BASE64_INVALID', 'storage', 'base64 内容不是可识别的图片格式')
    }
    if (detected !== declaredMime) {
        throw new CloudBaseSdkError(
            'STORAGE_MIME_MISMATCH', 'storage',
            `声明的 MIME ${declaredMime} 与文件内容 ${detected} 不一致`,
        )
    }
    return { mimeType: declaredMime, bytes }
}
