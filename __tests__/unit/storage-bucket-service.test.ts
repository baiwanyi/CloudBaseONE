/**
 * 存储桶服务单元测试：路径归属校验、签名 URL 有效期、存在性、对象信息、删除、
 * 游标分页列举与孤儿清理。
 * 复用约定：通过注入 BucketStorageApp 桩与可编程 BucketFileClient，不访问真实云存储；
 * 对官方端口的调用参数与结果收窄逐项断言。
 * 关键约束：越权路径与非法有效期必须在调用官方 API 前拒绝；列举响应 name 不在前缀内必须拒绝；
 * 游标未推进或缺失必须报错，防止死循环；cleanupOrphans 在 isReferenced 抛错时不得执行删除。
 */
import { describe, expect, it } from 'vitest'
import { CloudBaseSdkError } from '../../sdk/core'
import type { CloudBaseApp } from '../../sdk/core'
import {
    BucketStorageService,
    assertObjectPath,
    assertPathInPrefix,
    normalizePrefix,
    type BucketFileClient,
    type BucketRawObjectInfo,
    type BucketResponse,
    type BucketStorageApp,
    type BucketStorageServiceOptions,
} from '../../sdk/modules/storage'

/** 类型层面确认 CloudBaseApp 可直接作为存储桶服务的应用端口 */
type IsCloudBaseAppCompatible = CloudBaseApp extends BucketStorageApp ? true : false
const isCloudBaseAppCompatible: IsCloudBaseAppCompatible = true
void isCloudBaseAppCompatible

/** 捕获 CloudBaseSdkError（同步或异步） */
async function captureError(handler: () => unknown): Promise<CloudBaseSdkError> {
    try {
        await handler()
    } catch (error) {
        if (error instanceof CloudBaseSdkError) return error
        throw error
    }
    throw new Error('预期抛出 CloudBaseSdkError，实际未抛出')
}

/** 构造可编程对象客户端：默认所有操作成功，可通过 overrides 覆盖 */
function createFiles(overrides: Partial<BucketFileClient> = {}): BucketFileClient {
    return {
        createSignedUrl: async (): Promise<BucketResponse<{ readonly fullSignedURL: string }>> => ({
            data: { fullSignedURL: 'https://signed/object' },
            error: null,
        }),
        createSignedUrls: async (paths): Promise<BucketResponse<readonly { readonly path: string; readonly fullSignedURL: string | null; readonly error: string | null }[]>> => ({
            data: paths.map((path) => ({ path, fullSignedURL: `https://signed/${path}`, error: null })),
            error: null,
        }),
        exists: async (): Promise<BucketResponse<boolean>> => ({ data: true, error: null }),
        info: async (): Promise<BucketResponse<BucketRawObjectInfo>> => ({
            data: {
                name: 'families/f1/a.jpg',
                size: 1024,
                contentType: 'image/jpeg',
                etag: 'etag-1',
                lastModified: '2026-12-17T00:00:00Z',
                createdAt: '2026-12-16T00:00:00Z',
            },
            error: null,
        }),
        remove: async (paths): Promise<BucketResponse<readonly { readonly name?: string }[]>> => ({
            data: paths.map((name) => ({ name })),
            error: null,
        }),
        list: async (): Promise<BucketResponse<{ readonly objects: readonly { readonly name: string }[]; readonly hasNext?: boolean; readonly nextCursor?: string }>> => ({
            data: { objects: [], hasNext: false },
            error: null,
        }),
        ...overrides,
    }
}

/** 构造服务与 from 调用记录 */
function createService(
    files: BucketFileClient,
    options: Partial<BucketStorageServiceOptions> = {},
): { readonly service: BucketStorageService; readonly fromCalls: string[] } {
    const fromCalls: string[] = []
    const app: BucketStorageApp = {
        raw: {
            storage: {
                from: (bucketId: string): BucketFileClient => {
                    fromCalls.push(bucketId)
                    return files
                },
            },
        },
    }
    const service = new BucketStorageService(app, { bucket: 'pgstore', ...options })
    return { service, fromCalls }
}

/** 常用归属范围 */
const SCOPE = { prefix: 'families/f1' }

describe('对象路径与归属前缀校验', () => {
    it('合法对象路径通过', () => {
        expect(assertObjectPath('families/f1/a.jpg')).toBe('families/f1/a.jpg')
        expect(assertObjectPath('families/f1/子目录/图 1.png')).toBe('families/f1/子目录/图 1.png')
    })

    it('异常对象路径一律拒绝', async () => {
        const invalidPaths = [
            '', '   ', '/a', 'a/', 'a//b', 'a/./b', 'a/../b', 'a\\b', 'a\u0000b',
            'a/%2e%2e/b', 'a%2Fb', 'a/%5Cb',
        ]
        for (const path of invalidPaths) {
            const error = await captureError(() => assertObjectPath(path))
            expect(error.code).toBe('STORAGE_INVALID_PATH')
        }
    })

    it('前缀规范化去掉可选结尾斜杠并拒绝空前缀与危险段', () => {
        expect(normalizePrefix('families/f1')).toBe('families/f1')
        expect(normalizePrefix('families/f1/')).toBe('families/f1')
        for (const prefix of ['', '/', '/families', 'families//f1', 'families/../f1', 'families/f1//']) {
            expect((() => {
                try {
                    normalizePrefix(prefix)
                    return null
                } catch (error) {
                    return error instanceof CloudBaseSdkError ? error.code : 'UNKNOWN'
                }
            })()).toBe('STORAGE_INVALID_PATH')
        }
    })

    it('归属判断要求位于前缀目录下，同类前缀名不得越界', async () => {
        expect(assertPathInPrefix('families/f1/a.jpg', 'families/f1')).toBe('families/f1/a.jpg')
        expect(assertPathInPrefix('families/f1/a.jpg', 'families/f1/')).toBe('families/f1/a.jpg')
        expect((await captureError(() => assertPathInPrefix('families/f2/a.jpg', 'families/f1'))).code)
            .toBe('STORAGE_PATH_FORBIDDEN')
        expect((await captureError(() => assertPathInPrefix('families/f10/a.jpg', 'families/f1'))).code)
            .toBe('STORAGE_PATH_FORBIDDEN')
        expect((await captureError(() => assertPathInPrefix('families/f1', 'families/f1'))).code)
            .toBe('STORAGE_PATH_FORBIDDEN')
    })
})

describe('存储桶服务构造', () => {
    it('bucket 与有效期范围非法时构造期拒绝', async () => {
        const files = createFiles()
        expect((await captureError(() => createService(files, { bucket: '' }))).code).toBe('STORAGE_CONFIG_INVALID')
        expect((await captureError(() => createService(files, { bucket: ' pgstore' }))).code).toBe('STORAGE_CONFIG_INVALID')
        expect((await captureError(() => createService(files, { bucket: 'pg/store' }))).code).toBe('STORAGE_CONFIG_INVALID')
        expect((await captureError(() => createService(files, { minSignedUrlSeconds: 0 }))).code).toBe('STORAGE_CONFIG_INVALID')
        expect((await captureError(() => createService(files, { minSignedUrlSeconds: 900, maxSignedUrlSeconds: 300 }))).code)
            .toBe('STORAGE_CONFIG_INVALID')
        expect((await captureError(() => createService(files, { maxSignedUrlSeconds: 300.5 }))).code).toBe('STORAGE_CONFIG_INVALID')
    })
})

describe('签名 URL', () => {
    it('默认有效期取配置下限，download 选项透传', async () => {
        const calls: { path: string; expiresIn: number; options: unknown }[] = []
        const files = createFiles({
            createSignedUrl: async (path, expiresIn, options): Promise<BucketResponse<{ readonly fullSignedURL: string }>> => {
                calls.push({ path, expiresIn, options })
                return { data: { fullSignedURL: `https://signed/${path}` }, error: null }
            },
        })
        const { service, fromCalls } = createService(files)

        const url = await service.createSignedUrl('families/f1/a.jpg', { prefix: 'families/f1/' })
        expect(url).toBe('https://signed/families/f1/a.jpg')
        expect(calls[0]).toEqual({ path: 'families/f1/a.jpg', expiresIn: 300, options: undefined })
        expect(fromCalls).toEqual(['pgstore'])

        await service.createSignedUrl('families/f1/a.jpg', { prefix: 'families/f1', expiresIn: 900, download: 'a.jpg' })
        expect(calls[1]).toEqual({ path: 'families/f1/a.jpg', expiresIn: 900, options: { download: 'a.jpg' } })
    })

    it('越权路径与非法有效期在调用官方前拒绝', async () => {
        let callCount = 0
        const files = createFiles({
            createSignedUrl: async (): Promise<BucketResponse<{ readonly fullSignedURL: string }>> => {
                callCount += 1
                return { data: { fullSignedURL: 'https://signed/object' }, error: null }
            },
        })
        const { service } = createService(files)
        const customRange = createService(files, { minSignedUrlSeconds: 60, maxSignedUrlSeconds: 120 }).service

        expect((await captureError(() => service.createSignedUrl('families/f2/a.jpg', { prefix: 'families/f1' }))).code)
            .toBe('STORAGE_PATH_FORBIDDEN')
        expect((await captureError(() => service.createSignedUrl('families/f1/a.jpg', { prefix: 'families/f1', expiresIn: 299 }))).code)
            .toBe('STORAGE_INVALID_EXPIRY')
        expect((await captureError(() => service.createSignedUrl('families/f1/a.jpg', { prefix: 'families/f1', expiresIn: 901 }))).code)
            .toBe('STORAGE_INVALID_EXPIRY')
        expect((await captureError(() => service.createSignedUrl('families/f1/a.jpg', { prefix: 'families/f1', expiresIn: 300.5 }))).code)
            .toBe('STORAGE_INVALID_EXPIRY')
        expect(callCount).toBe(0)

        await customRange.createSignedUrl('families/f1/a.jpg', { prefix: 'families/f1', expiresIn: 60 })
        expect((await captureError(() => customRange.createSignedUrl('families/f1/a.jpg', { prefix: 'families/f1', expiresIn: 121 }))).code)
            .toBe('STORAGE_INVALID_EXPIRY')
        expect(callCount).toBe(1)
    })

    it('官方返回错误时归一为 STORAGE_SIGNED_URL_FAILED', async () => {
        const files = createFiles({
            createSignedUrl: async (): Promise<BucketResponse<{ readonly fullSignedURL: string }>> => ({
                data: null,
                error: new Error('rls select denied\u0000'),
            }),
        })
        const { service } = createService(files)

        const error = await captureError(() => service.createSignedUrl('families/f1/a.jpg', SCOPE))

        expect(error.code).toBe('STORAGE_SIGNED_URL_FAILED')
        expect(error.category).toBe('storage')
        expect(error.message).toBe('获取签名 URL 失败：rls select denied')
    })

    it('批量签名：越权整体拒绝，单项失败保留在条目中', async () => {
        let callCount = 0
        const files = createFiles({
            createSignedUrls: async (paths): Promise<BucketResponse<readonly { readonly path: string; readonly fullSignedURL: string | null; readonly error: string | null }[]>> => {
                callCount += 1
                return {
                    data: paths.map((path, index) => ({
                        path,
                        fullSignedURL: index === 0 ? `https://signed/${path}` : null,
                        error: index === 0 ? null : 'forbidden',
                    })),
                    error: null,
                }
            },
        })
        const { service } = createService(files)

        const entries = await service.createSignedUrls(
            ['families/f1/a.jpg', 'families/f1/b.jpg'],
            { prefix: 'families/f1', expiresIn: 600 },
        )
        expect(entries).toEqual([
            { path: 'families/f1/a.jpg', url: 'https://signed/families/f1/a.jpg', error: null },
            { path: 'families/f1/b.jpg', url: null, error: 'forbidden' },
        ])
        expect(callCount).toBe(1)

        expect((await captureError(() => service.createSignedUrls(
            ['families/f1/a.jpg', 'families/f2/b.jpg'],
            { prefix: 'families/f1' },
        ))).code).toBe('STORAGE_PATH_FORBIDDEN')
        expect(callCount).toBe(1)

        expect(await service.createSignedUrls([], { prefix: 'families/f1' })).toEqual([])
        expect(callCount).toBe(1)
        expect((await captureError(() => service.createSignedUrls([], { prefix: 'families/f1', expiresIn: 10 }))).code)
            .toBe('STORAGE_INVALID_EXPIRY')
    })
})

describe('存在性、对象信息与删除', () => {
    it('exists 透传结果并在错误时归一', async () => {
        let result: BucketResponse<boolean> = { data: true, error: null }
        const calls: string[] = []
        const files = createFiles({
            exists: async (path): Promise<BucketResponse<boolean>> => {
                calls.push(path)
                return result
            },
        })
        const { service } = createService(files)

        expect(await service.exists('families/f1/a.jpg', SCOPE)).toBe(true)
        result = { data: false, error: null }
        expect(await service.exists('families/f1/a.jpg', SCOPE)).toBe(false)
        result = { data: null, error: new Error('timeout') }
        expect((await captureError(() => service.exists('families/f1/a.jpg', SCOPE))).code).toBe('STORAGE_QUERY_FAILED')
        expect(calls).toEqual(['families/f1/a.jpg', 'families/f1/a.jpg', 'families/f1/a.jpg'])
        expect((await captureError(() => service.exists('families/f2/a.jpg', SCOPE))).code).toBe('STORAGE_PATH_FORBIDDEN')
    })

    it('info 只返回白名单字段', async () => {
        const files = createFiles({
            info: async (): Promise<BucketResponse<BucketRawObjectInfo>> => ({
                data: {
                    name: 'raw-name',
                    size: 2048,
                    contentType: 'image/png',
                    etag: null,
                    metadata: { owner: 'should-not-leak' },
                },
                error: null,
            }),
        })
        const { service } = createService(files)

        const info = await service.info('families/f1/a.png', SCOPE)

        expect(info).toEqual({
            path: 'families/f1/a.png',
            size: 2048,
            contentType: 'image/png',
            etag: null,
            lastModified: null,
            createdAt: null,
        })
        expect(JSON.stringify(info)).not.toContain('should-not-leak')
    })

    it('remove 校验全部路径后返回成功删除列表', async () => {
        const calls: string[][] = []
        const files = createFiles({
            remove: async (paths): Promise<BucketResponse<readonly { readonly name?: string }[]>> => {
                calls.push(paths)
                return { data: paths.map((name) => ({ name })), error: null }
            },
        })
        const { service } = createService(files)

        expect(await service.remove(['families/f1/a.jpg', 'families/f1/b.jpg'], SCOPE))
            .toEqual(['families/f1/a.jpg', 'families/f1/b.jpg'])
        expect(calls).toEqual([['families/f1/a.jpg', 'families/f1/b.jpg']])
        expect(await service.remove([], SCOPE)).toEqual([])
        expect(calls).toHaveLength(1)
        expect((await captureError(() => service.remove(['families/f1/a.jpg', 'families/f2/b.jpg'], SCOPE))).code)
            .toBe('STORAGE_PATH_FORBIDDEN')
        expect(calls).toHaveLength(1)

        const failing = createService(createFiles({
            remove: async (): Promise<BucketResponse<readonly { readonly name?: string }[]>> => ({
                data: null,
                error: new Error('delete denied'),
            }),
        })).service
        expect((await captureError(() => failing.remove(['families/f1/a.jpg'], SCOPE))).code)
            .toBe('STORAGE_REMOVE_FAILED')
    })
})

describe('列举对象', () => {
    it('按游标翻页并去重，请求前缀显式带结尾斜杠', async () => {
        const listCalls: { path?: string; options?: Record<string, unknown> }[] = []
        const files = createFiles({
            list: async (listPath, options): Promise<BucketResponse<{ readonly objects: readonly { readonly name: string }[]; readonly hasNext?: boolean; readonly nextCursor?: string }>> => {
                listCalls.push({ path: listPath, options: options === undefined ? undefined : { ...options } })
                if (options?.cursor === undefined) {
                    return {
                        data: {
                            objects: [{ name: 'families/f1/a.jpg' }, { name: 'families/f1/b.jpg' }],
                            hasNext: true,
                            nextCursor: 'cursor-2',
                        },
                        error: null,
                    }
                }
                return {
                    data: {
                        objects: [{ name: 'families/f1/c.jpg' }, { name: 'families/f1/a.jpg' }],
                        hasNext: false,
                    },
                    error: null,
                }
            },
        })
        const { service } = createService(files)

        const result = await service.listPaths('families/f1/', { pageSize: 2 })

        expect(result).toEqual({
            paths: ['families/f1/a.jpg', 'families/f1/b.jpg', 'families/f1/c.jpg'],
            isTruncated: false,
        })
        expect(listCalls[0]).toEqual({ path: 'families/f1/', options: { limit: 2, withDelimiter: false } })
        expect(listCalls[1]).toEqual({
            path: 'families/f1/',
            options: { limit: 2, withDelimiter: false, cursor: 'cursor-2' },
        })
    })

    it('达到 maxObjects 上限时截断并停止翻页', async () => {
        let callCount = 0
        const files = createFiles({
            list: async (): Promise<BucketResponse<{ readonly objects: readonly { readonly name: string }[]; readonly hasNext?: boolean; readonly nextCursor?: string }>> => {
                callCount += 1
                return {
                    data: {
                        objects: [{ name: 'families/f1/a.jpg' }, { name: 'families/f1/b.jpg' }],
                        hasNext: true,
                        nextCursor: 'next',
                    },
                    error: null,
                }
            },
        })
        const { service } = createService(files)

        const result = await service.listPaths('families/f1', { maxObjects: 2, pageSize: 2 })

        expect(result).toEqual({ paths: ['families/f1/a.jpg', 'families/f1/b.jpg'], isTruncated: true })
        expect(callCount).toBe(1)
    })

    it('响应缺少对象 name、游标缺失/不推进或 name 越出前缀时拒绝', async () => {
        const missingKey = createService(createFiles({
            list: async (): Promise<BucketResponse<{ readonly objects: readonly { readonly name: string }[]; readonly hasNext?: boolean }>> => ({
                data: { objects: [{ name: '' }], hasNext: false },
                error: null,
            }),
        })).service
        expect((await captureError(() => missingKey.listPaths('families/f1'))).code).toBe('STORAGE_RESPONSE_INVALID')

        const missingCursor = createService(createFiles({
            list: async (): Promise<BucketResponse<{ readonly objects: readonly { readonly name: string }[]; readonly hasNext?: boolean; readonly nextCursor?: string }>> => ({
                data: { objects: [{ name: 'families/f1/a.jpg' }], hasNext: true },
                error: null,
            }),
        })).service
        expect((await captureError(() => missingCursor.listPaths('families/f1'))).code).toBe('STORAGE_RESPONSE_INVALID')

        const stuckCursor = createService(createFiles({
            list: async (): Promise<BucketResponse<{ readonly objects: readonly { readonly name: string }[]; readonly hasNext?: boolean; readonly nextCursor?: string }>> => ({
                data: { objects: [{ name: 'families/f1/a.jpg' }], hasNext: true, nextCursor: 'same' },
                error: null,
            }),
        })).service
        const stuckError = await captureError(() => stuckCursor.listPaths('families/f1'))
        expect(stuckError.code).toBe('STORAGE_RESPONSE_INVALID')

        const outsideKey = createService(createFiles({
            list: async (): Promise<BucketResponse<{ readonly objects: readonly { readonly name: string }[]; readonly hasNext?: boolean }>> => ({
                data: { objects: [{ name: 'families/f2/a.jpg' }], hasNext: false },
                error: null,
            }),
        })).service
        expect((await captureError(() => outsideKey.listPaths('families/f1'))).code).toBe('STORAGE_PATH_FORBIDDEN')

        const failing = createService(createFiles({
            list: async (): Promise<BucketResponse<{ readonly objects: readonly { readonly name: string }[]; readonly hasNext?: boolean }>> => ({
                data: null,
                error: new Error('list failed'),
            }),
        })).service
        expect((await captureError(() => failing.listPaths('families/f1'))).code).toBe('STORAGE_LIST_FAILED')

        expect((await captureError(() => missingKey.listPaths('families/f1', { pageSize: 0 }))).code)
            .toBe('STORAGE_CONFIG_INVALID')
        expect((await captureError(() => missingKey.listPaths('families/f1', { maxObjects: 1.5 }))).code)
            .toBe('STORAGE_CONFIG_INVALID')
    })
})

describe('孤儿清理', () => {
    /** 构造列举两对象并记录删除调用的客户端 */
    function createOrphanFixture(): {
        readonly files: BucketFileClient
        readonly removeCalls: string[][]
    } {
        const removeCalls: string[][] = []
        const files = createFiles({
            list: async (): Promise<BucketResponse<{ readonly objects: readonly { readonly name: string }[]; readonly hasNext?: boolean }>> => ({
                data: {
                    objects: [
                        { name: 'families/f1/keep.jpg' },
                        { name: 'families/f1/orphan-1.jpg' },
                        { name: 'families/f1/orphan-2.jpg' },
                    ],
                    hasNext: false,
                },
                error: null,
            }),
            remove: async (paths): Promise<BucketResponse<readonly { readonly name?: string }[]>> => {
                removeCalls.push([...paths])
                return { data: paths.map((name) => ({ name })), error: null }
            },
        })
        return { files, removeCalls }
    }

    it('只删除未被引用的对象并返回摘要', async () => {
        const { files, removeCalls } = createOrphanFixture()
        const { service } = createService(files)

        const result = await service.cleanupOrphans({
            prefix: 'families/f1',
            isReferenced: (path): boolean => path.endsWith('keep.jpg'),
        })

        expect(result).toEqual({
            scanned: 3,
            orphans: ['families/f1/orphan-1.jpg', 'families/f1/orphan-2.jpg'],
            deleted: ['families/f1/orphan-1.jpg', 'families/f1/orphan-2.jpg'],
            isTruncated: false,
        })
        expect(removeCalls).toEqual([['families/f1/orphan-1.jpg', 'families/f1/orphan-2.jpg']])
    })

    it('dryRun 只返回待删清单不执行删除；无孤儿时不调用删除', async () => {
        const { files, removeCalls } = createOrphanFixture()
        const { service } = createService(files)

        const dry = await service.cleanupOrphans({
            prefix: 'families/f1',
            isReferenced: async (path): Promise<boolean> => path.endsWith('keep.jpg'),
            dryRun: true,
        })
        expect(dry.deleted).toEqual([])
        expect(dry.orphans).toHaveLength(2)
        expect(removeCalls).toHaveLength(0)

        const none = await service.cleanupOrphans({
            prefix: 'families/f1',
            isReferenced: (): boolean => true,
        })
        expect(none).toEqual({
            scanned: 3,
            orphans: [],
            deleted: [],
            isTruncated: false,
        })
        expect(removeCalls).toHaveLength(0)
    })

    it('isReferenced 抛错时向上传播且不执行删除', async () => {
        const { files, removeCalls } = createOrphanFixture()
        const { service } = createService(files)

        await expect(service.cleanupOrphans({
            prefix: 'families/f1',
            isReferenced: async (): Promise<boolean> => {
                throw new Error('数据库不可用')
            },
        })).rejects.toThrow('数据库不可用')
        expect(removeCalls).toHaveLength(0)
    })
})
