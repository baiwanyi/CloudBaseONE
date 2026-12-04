/**
 * 云存储服务单元测试：base64 头部与魔数校验、图片样式编译、上传/显示/删除流程与权限判定。
 * 关键约束：全部为纯函数与可编程桩断言，不加载真实 SDK、不访问云环境。
 */
import { describe, expect, it, vi } from 'vitest'
import {
    StorageService,
    applyImageStyle,
    buildImageStyle,
    detectImageMime,
    isBase64ImageInput,
    parseBase64Image,
} from '../../sdk/modules/storage'
import { CloudBaseSdkError } from '../../sdk/core'

/** 1x1 PNG 的 base64 内容 */
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='

/** 构造 data URL */
function dataUrl(mime: string, payload: string): string {
    return `data:${mime};base64,${payload}`
}

/** 捕获 CloudBaseSdkError */
function captureError(handler: () => void): CloudBaseSdkError {
    try {
        handler()
    } catch (error) {
        if (error instanceof CloudBaseSdkError) return error
        throw error
    }
    throw new Error('预期抛出 CloudBaseSdkError，实际未抛出')
}

describe('云存储：base64 校验', () => {
    it('识别 base64 输入对象', () => {
        expect(isBase64ImageInput({ base64: 'x' })).toBe(true)
        expect(isBase64ImageInput('x')).toBe(false)
    })

    it('按魔数推断图片 MIME', () => {
        expect(detectImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png')
        expect(detectImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
        expect(detectImageMime(new Uint8Array([1, 2, 3]))).toBeUndefined()
    })

    it('解析合法 data URL 并校验魔数一致性', () => {
        const result = parseBase64Image({ base64: dataUrl('image/png', PNG_BASE64) })

        expect(result.mimeType).toBe('image/png')
        expect(result.bytes.byteLength).toBeGreaterThan(0)
        expect(detectImageMime(result.bytes)).toBe('image/png')
    })

    it('拒绝非法头部、非图片 MIME 与伪造声明', () => {
        expect(captureError(() => parseBase64Image({ base64: 'not-a-data-url' })).code)
            .toBe('STORAGE_BASE64_INVALID')
        expect(captureError(() => parseBase64Image({ base64: dataUrl('text/plain', 'aGVsbG8=') })).code)
            .toBe('STORAGE_BASE64_INVALID')
        expect(captureError(() => parseBase64Image({ base64: dataUrl('image/jpeg', PNG_BASE64) })).code)
            .toBe('STORAGE_MIME_MISMATCH')
    })

    it('拒绝不在白名单的 MIME 与超大小内容', () => {
        expect(captureError(() => parseBase64Image(
            { base64: dataUrl('image/png', PNG_BASE64) },
            { allowedMimeTypes: ['image/webp'] },
        )).code).toBe('STORAGE_MIME_NOT_ALLOWED')
        expect(captureError(() => parseBase64Image(
            { base64: dataUrl('image/png', PNG_BASE64) },
            { maxBytes: 4 },
        )).code).toBe('STORAGE_FILE_TOO_LARGE')
    })

    it('支持裸 base64 并依赖显式 MIME', () => {
        const result = parseBase64Image({ base64: PNG_BASE64, mimeType: 'image/png' })
        expect(result.mimeType).toBe('image/png')
    })

    it('WebP 必须同时具有 RIFF 头与 WEBP 标记', () => {
        const webp = new Uint8Array(12)
        webp.set([0x52, 0x49, 0x46, 0x46], 0)
        webp.set([0x57, 0x45, 0x42, 0x50], 8)
        expect(detectImageMime(webp)).toBe('image/webp')

        const forged = new Uint8Array(12)
        forged.set([0x57, 0x45, 0x42, 0x50], 8)
        expect(detectImageMime(forged)).toBeUndefined()
    })

    it('在解码前拒绝超大 base64', () => {
        const huge = `data:image/png;base64,${'A'.repeat(1000)}`
        expect(captureError(() => parseBase64Image({ base64: huge }, { maxBytes: 100 })).code)
            .toBe('STORAGE_FILE_TOO_LARGE')
    })

    it('扣除 padding 后精确判定边界大小', () => {
        let atLimitCode: string | undefined
        try {
            parseBase64Image({ base64: dataUrl('image/png', 'AAAAAA==') }, { maxBytes: 4 })
        } catch (error) {
            atLimitCode = error instanceof CloudBaseSdkError ? error.code : 'UNEXPECTED'
        }
        expect(atLimitCode).not.toBe('STORAGE_FILE_TOO_LARGE')

        expect(captureError(() => parseBase64Image(
            { base64: dataUrl('image/png', 'AAAAAAAA') },
            { maxBytes: 4 },
        )).code).toBe('STORAGE_FILE_TOO_LARGE')
    })

    it('白名单 MIME 项裁剪空白后匹配', () => {
        expect(parseBase64Image(
            { base64: dataUrl('image/png', PNG_BASE64) },
            { allowedMimeTypes: [' image/png '] },
        ).mimeType).toBe('image/png')
    })
})

describe('云存储：图片样式', () => {
    it('编译缩放与限定宽高', () => {
        expect(buildImageStyle({ resize: { mode: 'percent', value: 50 } })).toBe('imageMogr2/thumbnail/!50p')
        expect(buildImageStyle({ resize: { mode: 'width', value: 200 } })).toBe('imageMogr2/thumbnail/200x')
        expect(buildImageStyle({ resize: { mode: 'height', value: 200 } })).toBe('imageMogr2/thumbnail/x200')
        expect(buildImageStyle({ resize: { mode: 'fit', value: [200, 300] } })).toBe('imageMogr2/thumbnail/200x300')
        expect(buildImageStyle({ resize: { mode: 'fill', value: [200, 300] } })).toBe('imageMogr2/thumbnail/200x300!')
    })

    it('编译裁剪、圆角、旋转、格式与质量', () => {
        const style = buildImageStyle({
            crop: { width: 300, height: 400, gravity: 'center' },
            radius: 20,
            rotate: 90,
            format: 'webp',
            quality: 80,
            slim: true,
        })

        expect(style).toContain('crop/300x400/gravity/center')
        expect(style).toContain('rradius/20')
        expect(style).toContain('rotate/90')
        expect(style).toContain('format/webp')
        expect(style).toContain('rquality/80')
        expect(style).toContain('imageSlim')
    })

    it('水印与极智压缩作为独立操作与 imageMogr2 并列', () => {
        const style = buildImageStyle({
            resize: { mode: 'width', value: 200 },
            watermark: { text: 'CloudBase', fontSize: 30, gravity: 'southeast' },
            slim: true,
        })

        expect(style.startsWith('imageMogr2/thumbnail/200x|')).toBe(true)
        expect(style).toContain('|watermark/2/text/')
        expect(style.endsWith('|imageSlim')).toBe(true)
    })

    it('拒绝样式名与其它字段共存', () => {
        expect(captureError(() => buildImageStyle({
            styleName: 'thumb', resize: { mode: 'width', value: 100 },
        })).code).toBe('STORAGE_STYLE_INVALID')
    })

    it('拒绝超长水印文字', () => {
        expect(captureError(() => buildImageStyle({
            watermark: { text: 'x'.repeat(513) },
        })).code).toBe('STORAGE_STYLE_INVALID')
    })

    it('拒绝非法数值与注入字符', () => {
        expect(captureError(() => buildImageStyle({ resize: { mode: 'percent', value: 0 } })).code)
            .toBe('STORAGE_STYLE_INVALID')
        expect(captureError(() => buildImageStyle({ styleName: 'a/../b' })).code)
            .toBe('STORAGE_STYLE_INVALID')
        expect(captureError(() => buildImageStyle({ format: 'exe' as never })).code)
            .toBe('STORAGE_STYLE_INVALID')
    })

    it('把样式附加到 URL', () => {
        const url = 'https://example.com/a.png'
        expect(applyImageStyle(url, { resize: { mode: 'width', value: 100 } }))
            .toBe('https://example.com/a.png?imageMogr2/thumbnail/100x')
        expect(applyImageStyle(`${url}?x=1`, { styleName: 'thumb' }))
            .toBe(`${url}?x=1&imageView2/style/thumb`)
    })

    it('拒绝在已含处理参数的链接上重复追加样式', () => {
        expect(captureError(() => applyImageStyle(
            'https://example.com/a.png?imageMogr2/thumbnail/100x',
            { resize: { mode: 'width', value: 200 } },
        )).code).toBe('STORAGE_STYLE_CONFLICT')
    })
})

/** 构造测试用应用桩 */
function createAppStub(overrides: Record<string, unknown> = {}) {
    const auth = {
        getSession: vi.fn(async () => ({
            data: { session: { accessToken: 'at' } as { accessToken: string } | null },
            error: null as unknown,
        })),
    }
    const raw = {
        uploadFile: vi.fn(async () => ({ fileID: 'cloud://env/uploads/a.png', requestId: 'r1' })),
        getTempFileURL: vi.fn(async () => ({
            fileList: [{ fileID: 'cloud://env/uploads/a.png', tempFileURL: 'https://cdn/a.png' }],
        })),
        deleteFile: vi.fn(async () => ({ fileList: [{ fileID: 'cloud://env/uploads/a.png' }] })),
        ...overrides,
    }
    return { app: { getAuth: () => auth, raw } as never, auth, raw }
}

describe('云存储：服务流程', () => {
    it('上传 base64 图片：校验后调用官方 API', async () => {
        const { app, raw } = createAppStub()
        const service = new StorageService(app, { requireAuth: false })
        const result = await service.upload(
            { base64: dataUrl('image/png', PNG_BASE64) },
            { cloudPath: 'uploads/a.png' },
        )

        expect(result.fileID).toBe('cloud://env/uploads/a.png')
        expect(result.mimeType).toBe('image/png')
        expect(raw.uploadFile).toHaveBeenCalledTimes(1)
    })

    it('显示文件：附加样式参数', async () => {
        const { app } = createAppStub()
        const service = new StorageService(app, { requireAuth: false })
        const url = await service.display('cloud://env/uploads/a.png', {
            style: { resize: { mode: 'width', value: 100 } },
        })

        expect(url).toBe('https://cdn/a.png?imageMogr2/thumbnail/100x')
    })

    it('删除文件：返回归一结果', async () => {
        const { app } = createAppStub()
        const service = new StorageService(app, { requireAuth: false })
        const result = await service.remove(['cloud://env/uploads/a.png'])

        expect(result.succeeded).toBe(1)
        expect(result.failed).toBe(0)
        expect(result.items[0]?.success).toBe(true)
    })

    it('拒绝非法 fileID 与未登录访问', async () => {
        const { app, auth } = createAppStub()
        const service = new StorageService(app)

        await expect(service.display('https://evil.com/a.png')).rejects.toBeInstanceOf(CloudBaseSdkError)
        auth.getSession.mockResolvedValueOnce({ data: { session: null }, error: null })
        await expect(service.display('cloud://env/uploads/a.png')).rejects.toBeInstanceOf(CloudBaseSdkError)
    })

    it('批量显示只发起一次官方请求与一次鉴权', async () => {
        const { app, raw, auth } = createAppStub({
            getTempFileURL: vi.fn(async () => ({
                fileList: [
                    { fileID: 'cloud://env/uploads/a.png', tempFileURL: 'https://cdn/a.png' },
                    { fileID: 'cloud://env/uploads/b.png', tempFileURL: 'https://cdn/b.png' },
                ],
            })),
        })
        const service = new StorageService(app)

        const urls = await service.displayBatch([
            'cloud://env/uploads/a.png', 'cloud://env/uploads/b.png',
        ])

        expect(urls).toEqual(['https://cdn/a.png', 'https://cdn/b.png'])
        expect(raw.getTempFileURL).toHaveBeenCalledTimes(1)
        expect(auth.getSession).toHaveBeenCalledTimes(1)
    })

    it('删除时缺失结果项判为失败', async () => {
        const { app } = createAppStub({
            deleteFile: vi.fn(async () => ({ fileList: [{ fileID: 'cloud://env/uploads/a.png' }] })),
        })
        const service = new StorageService(app, { requireAuth: false })

        await expect(service.remove([
            'cloud://env/uploads/a.png', 'cloud://env/uploads/b.png',
        ])).rejects.toMatchObject({ code: 'STORAGE_REMOVE_PARTIAL' })
    })

    it('删除顶层错误码直接抛出', async () => {
        const { app } = createAppStub({
            deleteFile: vi.fn(async () => ({ code: 'STORAGE_EXCEED_AUTHORITY', message: 'no permission' })),
        })
        const service = new StorageService(app, { requireAuth: false })

        await expect(service.remove(['cloud://env/uploads/a.png']))
            .rejects.toMatchObject({ code: 'STORAGE_EXCEED_AUTHORITY' })
    })

    it('拒绝非法的权限错误码配置', () => {
        const { app } = createAppStub()
        expect(() => new StorageService(app, { authErrorCode: 'E_ANY' }))
            .toThrow(CloudBaseSdkError)
    })

    it('拒绝非法的路径前缀配置', () => {
        const { app } = createAppStub()
        expect(() => new StorageService(app, { pathPrefix: '../../etc' }))
            .toThrow(CloudBaseSdkError)
    })

    it('兼容 error 为 undefined 的会话返回', async () => {
        const { app, auth } = createAppStub()
        auth.getSession.mockResolvedValueOnce({ data: { session: { accessToken: 'at' } } } as never)
        const service = new StorageService(app)

        await expect(service.display('cloud://env/uploads/a.png')).resolves.toBe('https://cdn/a.png')
    })
})
