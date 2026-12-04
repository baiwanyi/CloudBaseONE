/**
 * 云存储服务公共类型：上传内容、图片样式、服务配置与操作结果。
 * 复用约定：样式以结构化字段描述，由 style.ts 统一编译为官方 imageMogr2 参数，禁止外部拼接字符串。
 * 关键约束：样式数值有明确范围；权限判定由服务端安全规则兜底，本模块只做前置便捷校验。
 */
import type { BlobLike } from '../../types'

/** 图片缩放方式 */
export type ImageResizeMode = 'percent' | 'width' | 'height' | 'fit' | 'fill'

/** 裁剪锚点（九宫格）：运行时白名单与类型单一数据源 */
export const IMAGE_GRAVITIES = [
    'center', 'north', 'south', 'east', 'west',
    'northeast', 'northwest', 'southeast', 'southwest',
] as const
export type ImageGravity = typeof IMAGE_GRAVITIES[number]

/** 图片输出格式：运行时白名单与类型单一数据源 */
export const IMAGE_FORMATS = [
    'jpg', 'png', 'webp', 'gif', 'heif', 'avif', 'tpg', 'astc', 'src',
] as const
export type ImageFormat = typeof IMAGE_FORMATS[number]

/** 文字水印配置：文字需经 URL 安全 Base64 编码后交给数据处理服务 */
export interface ImageWatermark {
    text: string
    fontSize?: number
    color?: string
    opacity?: number
    gravity?: ImageGravity
    dx?: number
    dy?: number
    font?: string
}

/** 图片样式：尺寸、裁剪、水印、压缩等，编译为 imageMogr2 参数 */
export interface ImageStyle {
    /** 缩放：percent 用 1-1000，其余用像素 1-10000 */
    resize?: { mode: ImageResizeMode; value: number | [number, number] }
    /** 缩放裁剪：按锚点裁剪到指定宽高 */
    crop?: { width: number; height: number; gravity?: ImageGravity }
    /** 自定义裁剪：宽×高×水平偏移×垂直偏移 */
    cut?: { width: number; height: number; dx: number; dy: number }
    /** 圆角半径（1 ~ 原图最小边的一半） */
    radius?: number
    /** 顺时针旋转角度 0-360 */
    rotate?: number
    /** 输出格式 */
    format?: ImageFormat
    /** 相对质量 0-100 */
    quality?: number
    /** 高斯模糊半径与标准差，1-500 */
    blur?: { radius: number; sigma: number }
    /** 锐化 10-300 */
    sharpen?: number
    /** 文字水印 */
    watermark?: ImageWatermark
    /** 极智压缩（需控制台开通） */
    slim?: boolean
    /** 控制台预置样式名，使用 imageView2/style/<name> */
    styleName?: string
}

/** base64 编码的图片输入 */
export interface Base64ImageInput {
    /** data URL 或裸 base64 字符串 */
    base64: string
    /** 声明的 MIME，用于裸 base64；data URL 时以其头部为准 */
    mimeType?: string
}

/** 上传内容：字节数组 / 文本内容 / 浏览器 Blob / base64 图片 */
export type StorageUploadBody = Uint8Array | string | BlobLike | Base64ImageInput

/** 上传选项 */
export interface StorageUploadOptions {
    /** 云端路径（含文件名），默认按策略生成 */
    cloudPath?: string
    /** 声明的 MIME；base64 输入以解析结果为准 */
    mimeType?: string
    /** 上传进度回调 */
    onUploadProgress?: (progress: { loaded: number; total: number }) => void
    /** 是否要求登录态，覆盖服务配置 */
    requireAuth?: boolean
}

/** 上传结果 */
export interface StorageUploadResult {
    fileID: string
    cloudPath: string
    size: number
    mimeType: string
}

/** 显示选项 */
export interface StorageDisplayOptions {
    /** 图片样式；为空则返回原图链接 */
    style?: ImageStyle
    /** 临时链接有效期（秒），默认 300，上限 900 */
    expiresIn?: number
    /** 是否要求登录态，覆盖服务配置 */
    requireAuth?: boolean
}

/** 删除选项 */
export interface StorageRemoveOptions {
    /** 是否要求登录态，覆盖服务配置 */
    requireAuth?: boolean
}

/** 单项删除结果 */
export interface StorageRemoveItem {
    fileID: string
    success: boolean
    code?: string
    message?: string
}

/** 删除结果 */
export interface StorageRemoveResult {
    items: StorageRemoveItem[]
    succeeded: number
    failed: number
}

/** 服务配置 */
export interface StorageServiceConfig {
    /** 路径前缀，默认 uploads */
    pathPrefix?: string
    /** 允许的 MIME 列表；缺省允许常见图片与非图片类型 */
    allowedMimeTypes?: string[]
    /** 单文件大小上限（字节），默认 10 MiB */
    maxFileSize?: number
    /** 临时链接有效期上限（秒），默认 900 */
    maxExpiry?: number
    /** 默认是否要求登录态，默认 true */
    requireAuth?: boolean
    /** 未登录时抛出的错误码，默认 STORAGE_AUTH_REQUIRED */
    authErrorCode?: string
}
