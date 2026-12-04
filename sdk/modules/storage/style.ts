/**
 * 图片样式编译：把结构化 ImageStyle 转为官方 imageMogr2 / imageView2 参数。
 * 复用约定：所有数值与枚举在此校验并拼接，禁止调用方直接传字符串参数。
 * 关键约束：【安全设计说明】只输出白名单枚举与受限数值，杜绝样式字符串注入；水印文字按官方要求做 URL 安全 Base64。
 */
import { IMAGE_FORMATS, IMAGE_GRAVITIES } from './types'
import type { ImageGravity, ImageStyle, ImageWatermark } from './types'
import { CloudBaseSdkError } from '../../core'

/** 样式名白名单：字母、数字、下划线、连字符 */
const STYLE_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u

/** 水印文字最大字节数：控制 Base64 编码开销与 URL 长度 */
const MAX_WATERMARK_BYTES = 512

/** 断言整数落在指定区间 */
function assertRange(value: number, min: number, max: number, field: string): number {
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new CloudBaseSdkError('STORAGE_STYLE_INVALID', 'storage', `${field} 必须是 ${min}-${max} 之间的整数`)
    }
    return value
}

/** 校验裁剪锚点 */
function gravityOf(value: ImageGravity | undefined): ImageGravity {
    if (value === undefined) return 'center'
    if (!(IMAGE_GRAVITIES as readonly string[]).includes(value)) {
        throw new CloudBaseSdkError('STORAGE_STYLE_INVALID', 'storage', `无效的裁剪锚点: ${value}`)
    }
    return value
}

/** URL 安全 Base64 编码（UTF-8），用于水印文字与颜色 */
function toUrlSafeBase64(text: string): string {
    const bytes = new TextEncoder().encode(text)
    let binary = ''
    for (const byte of bytes) binary += String.fromCharCode(byte)
    return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')
}

/** 编译文字水印：watermark/2/text/.../font/.../fontsize/.../fill/.../dissolve/.../gravity/.../dx/.../dy/... */
function compileWatermark(watermark: ImageWatermark): string {
    assertRange(new TextEncoder().encode(watermark.text).length, 1, MAX_WATERMARK_BYTES, '水印文字字节数')
    const fontSize = assertRange(watermark.fontSize ?? 30, 1, 300, '水印字号')
    const opacity = assertRange(watermark.opacity ?? 80, 1, 100, '水印透明度')
    const dx = assertRange(watermark.dx ?? 10, -1000, 1000, '水印水平偏移')
    const dy = assertRange(watermark.dy ?? 10, -1000, 1000, '水印垂直偏移')
    const font = toUrlSafeBase64(watermark.font ?? 'Helvetica')
    const color = toUrlSafeBase64(watermark.color ?? '#000000')
    const text = toUrlSafeBase64(watermark.text)
    return [
        'watermark/2',
        `text/${text}`,
        `font/${font}`,
        `fontsize/${String(fontSize)}`,
        `fill/${color}`,
        `dissolve/${String(opacity)}`,
        `gravity/${gravityOf(watermark.gravity)}`,
        `dx/${String(dx)}`,
        `dy/${String(dy)}`,
    ].join('/')
}

/** 编译缩放参数 */
function compileResize(resize: NonNullable<ImageStyle['resize']>): string {
    const { mode, value } = resize
    if (mode === 'percent') {
        if (typeof value !== 'number') {
            throw new CloudBaseSdkError('STORAGE_STYLE_INVALID', 'storage', '百分比缩放需要单个数值')
        }
        return `thumbnail/!${String(assertRange(value, 1, 1000, '缩放百分比'))}p`
    }
    if (mode === 'width' || mode === 'height') {
        if (typeof value !== 'number') {
            throw new CloudBaseSdkError('STORAGE_STYLE_INVALID', 'storage', '定边缩放需要单个数值')
        }
        const size = String(assertRange(value, 1, 10000, '缩放尺寸'))
        return mode === 'width' ? `thumbnail/${size}x` : `thumbnail/x${size}`
    }
    if (!Array.isArray(value) || value.length !== 2) {
        throw new CloudBaseSdkError('STORAGE_STYLE_INVALID', 'storage', '限定宽高需要 [width, height]')
    }
    const width = String(assertRange(value[0] ?? 0, 1, 10000, '缩放宽度'))
    const height = String(assertRange(value[1] ?? 0, 1, 10000, '缩放高度'))
    return `thumbnail/${width}x${height}${mode === 'fill' ? '!' : ''}`
}

/** 编译 imageMogr2 基础处理子操作 */
function compileMogr2Operations(style: ImageStyle): string[] {
    const parts: string[] = []
    if (style.resize !== undefined) parts.push(compileResize(style.resize))
    if (style.crop !== undefined) {
        const width = String(assertRange(style.crop.width, 1, 10000, '裁剪宽度'))
        const height = String(assertRange(style.crop.height, 1, 10000, '裁剪高度'))
        parts.push(`crop/${width}x${height}/gravity/${gravityOf(style.crop.gravity)}`)
    }
    if (style.cut !== undefined) {
        const width = String(assertRange(style.cut.width, 1, 10000, '裁剪宽度'))
        const height = String(assertRange(style.cut.height, 1, 10000, '裁剪高度'))
        const dx = String(assertRange(style.cut.dx, 0, 10000, '水平偏移'))
        const dy = String(assertRange(style.cut.dy, 0, 10000, '垂直偏移'))
        parts.push(`cut/${width}x${height}x${dx}x${dy}`)
    }
    if (style.radius !== undefined) parts.push(`rradius/${String(assertRange(style.radius, 1, 1000, '圆角半径'))}`)
    if (style.rotate !== undefined) parts.push(`rotate/${String(assertRange(style.rotate, 0, 360, '旋转角度'))}`)
    if (style.format !== undefined) {
        if (!(IMAGE_FORMATS as readonly string[]).includes(style.format)) {
            throw new CloudBaseSdkError('STORAGE_STYLE_INVALID', 'storage', `无效的输出格式: ${style.format}`)
        }
        parts.push(`format/${style.format}`)
    }
    if (style.quality !== undefined) parts.push(`rquality/${String(assertRange(style.quality, 0, 100, '图片质量'))}`)
    if (style.blur !== undefined) {
        const radius = String(assertRange(style.blur.radius, 1, 500, '模糊半径'))
        const sigma = String(assertRange(style.blur.sigma, 1, 500, '模糊标准差'))
        parts.push(`blur/${radius}x${sigma}`)
    }
    if (style.sharpen !== undefined) parts.push(`sharpen/${String(assertRange(style.sharpen, 10, 300, '锐化强度'))}`)
    return parts
}

/** 编译图片样式为官方参数串（不含前导 ?，多个操作以 | 分隔） */
export function buildImageStyle(style: ImageStyle): string {
    const explicitKeys = [
        style.resize, style.crop, style.cut, style.radius, style.rotate,
        style.format, style.quality, style.blur, style.sharpen, style.watermark,
        style.slim,
    ].filter((item) => item !== undefined)
    if (style.styleName !== undefined) {
        if (!STYLE_NAME_PATTERN.test(style.styleName)) {
            throw new CloudBaseSdkError('STORAGE_STYLE_INVALID', 'storage', '样式名包含非法字符')
        }
        if (explicitKeys.length > 0) {
            throw new CloudBaseSdkError(
                'STORAGE_STYLE_INVALID', 'storage', 'styleName 不能与其它样式字段同时使用',
            )
        }
        return `imageView2/style/${style.styleName}`
    }
    const operations: string[] = []
    const mogr2Parts = compileMogr2Operations(style)
    if (mogr2Parts.length > 0) operations.push(`imageMogr2/${mogr2Parts.join('/')}`)
    if (style.watermark !== undefined) operations.push(compileWatermark(style.watermark))
    if (style.slim === true) operations.push('imageSlim')
    return operations.join('|')
}

/** 把样式参数附加到访问 URL，返回新 URL */
export function applyImageStyle(url: string, style: ImageStyle): string {
    const params = buildImageStyle(style)
    if (params === '') return url
    const query = url.split('?', 2)[1] ?? ''
    if (/imageMogr2|imageView2|watermark\/2|imageSlim/u.test(query)) {
        throw new CloudBaseSdkError('STORAGE_STYLE_CONFLICT', 'storage', '访问链接已包含图片处理参数')
    }
    const separator = url.includes('?') ? '&' : '?'
    return `${url}${separator}${params}`
}
