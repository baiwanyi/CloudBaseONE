/**
 * 输入校验单元测试：上传 MIME 白名单、魔数与声明一致性、文件体积上限、魔数判定。
 * 关键约束：MIME 与魔数不一致一律拒绝，以魔数为准；超限在解码后立即拒绝，
 * 不让超限载荷进入后续转发环节。
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { resetConfigCache } from '../../../cloudbase/cloudfunctions/wechat/lib/config'
import { ProxyError } from '../../../cloudbase/cloudfunctions/wechat/lib/errors'
import { decodeUpload, detectUploadMime } from '../../../cloudbase/cloudfunctions/wechat/lib/forward'

/** PNG 文件头 */
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** JPEG 文件头 */
const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0]

/** GIF 文件头 */
const GIF_HEAD = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]

/** 构造带指定文件头的缓冲区 */
function withHead(head: readonly number[], totalLength = 64): Buffer {
    const buffer = Buffer.alloc(totalLength, 0x41)
    head.forEach((byte, index) => {
        buffer[index] = byte
    })
    return buffer
}

/** 断言抛出的是指定错误码的 ProxyError */
function expectProxyError(run: () => unknown, code: string): void {
    try {
        run()
        throw new Error('期望抛出 ProxyError，实际未抛出')
    } catch (error) {
        expect(error).toBeInstanceOf(ProxyError)
        if (error instanceof ProxyError) {
            expect(error.code).toBe(code)
        }
    }
}

beforeAll(() => {
    process.env['CLOUDBASE_ENV_ID'] = 'test-env'
    process.env['CLOUDBASE_MASTER_KEY'] = Buffer.alloc(32, 7).toString('base64')
    process.env['WECHAT_MAX_MEDIA_BYTES'] = '1024'
    resetConfigCache()
})

describe('魔数判定', () => {
    it('识别 JPEG', () => {
        expect(detectUploadMime(Uint8Array.from(withHead(JPEG_HEAD)))).toBe('image/jpeg')
    })

    it('识别 PNG', () => {
        expect(detectUploadMime(Uint8Array.from(withHead(PNG_HEAD)))).toBe('image/png')
    })

    it('识别 GIF', () => {
        expect(detectUploadMime(Uint8Array.from(withHead(GIF_HEAD)))).toBe('image/gif')
    })

    it('未知格式返回 null', () => {
        expect(detectUploadMime(Uint8Array.from(withHead([0x00, 0x01, 0x02])))).toBeNull()
    })

    it('长度不足文件头时返回 null', () => {
        expect(detectUploadMime(Uint8Array.from([0x89, 0x50]))).toBeNull()
    })
})

describe('上传解码与校验', () => {
    it('合法 PNG 解码成功', () => {
        const result = decodeUpload({
            name: 'cover.png',
            mime: 'image/png',
            dataBase64: withHead(PNG_HEAD).toString('base64'),
        })
        expect(result.mime).toBe('image/png')
        expect(result.bytes.length).toBe(64)
    })

    it('MIME 不在白名单时拒绝', () => {
        expectProxyError(
            () =>
                decodeUpload({
                    name: 'clip.mp4',
                    mime: 'video/mp4',
                    dataBase64: withHead([0x00, 0x00, 0x00, 0x18]).toString('base64'),
                }),
            'BAD_REQUEST',
        )
    })

    it('声明类型与实际魔数不一致时拒绝', () => {
        expectProxyError(
            () =>
                decodeUpload({
                    name: 'fake.png',
                    mime: 'image/png',
                    dataBase64: withHead(JPEG_HEAD).toString('base64'),
                }),
            'BAD_REQUEST',
        )
    })

    it('非图片内容伪装成 jpeg 时拒绝', () => {
        expectProxyError(
            () =>
                decodeUpload({
                    name: 'script.jpg',
                    mime: 'image/jpeg',
                    dataBase64: Buffer.from('#!/bin/sh\nrm -rf /').toString('base64'),
                }),
            'BAD_REQUEST',
        )
    })

    it('空文件拒绝', () => {
        expectProxyError(
            () => decodeUpload({ name: 'empty.png', mime: 'image/png', dataBase64: '' }),
            'BAD_REQUEST',
        )
    })

    it('超过文件体积上限返回 413', () => {
        expectProxyError(
            () =>
                decodeUpload({
                    name: 'big.png',
                    mime: 'image/png',
                    dataBase64: withHead(PNG_HEAD, 2048).toString('base64'),
                }),
            'PAYLOAD_TOO_LARGE',
        )
    })
})
