/**
 * 存储桶服务门面：基于官方 app.storage.from(bucket) 的 Neo 环境对象接口，面向服务端文件管理。
 * 复用约定：对象路径与归属前缀校验在 path.ts 收口；官方 { data, error } 结果统一收窄为业务结果或
 * CloudBaseSdkError；bucket、有效期范围与分页上限由配置显式校验。
 * 关键约束：所有操作要求对象路径位于调用方声明的归属前缀内（防跨租户访问）；
 * 签名 URL 有效期必须落在配置范围（默认 300–900 秒，即 5–15 分钟）；列举按游标分页并限制总量，
 * 响应 name 字段缺失或不在前缀内一律拒绝；权限最终由 storage.objects 的 RLS 与调用身份裁决。
 */
import { assertPathInPrefix, hasControlCharacters, normalizePrefix } from './path'
import { CloudBaseSdkError } from '../../core'

/** 默认签名 URL 有效期下限（秒）：5 分钟 */
const DEFAULT_MIN_SIGNED_URL_SECONDS = 300
/** 默认签名 URL 有效期上限（秒）：15 分钟 */
const DEFAULT_MAX_SIGNED_URL_SECONDS = 900
/** 默认单次列举条数上限 */
const DEFAULT_LIST_MAX_OBJECTS = 1_000
/** 默认每页列举条数 */
const DEFAULT_LIST_PAGE_SIZE = 100
/** 错误原因最大展示长度（码点） */
const MAX_REASON_LENGTH = 160

/** 对象元信息（白名单字段） */
export interface BucketObjectInfo {
    readonly path: string
    readonly size: number | null
    readonly contentType: string | null
    readonly etag: string | null
    readonly lastModified: string | null
    readonly createdAt: string | null
}

/** 官方单对象信息最小端口（字段均可选以兼容平台响应） */
export interface BucketRawObjectInfo {
    readonly name?: string
    readonly size?: number | null
    readonly contentType?: string | null
    readonly etag?: string | null
    readonly lastModified?: string | null
    readonly createdAt?: string | null
    readonly metadata?: unknown
}

/** 官方列举条目最小端口：真机实测 list 返回条目使用 name 字段承载完整对象路径 */
export interface BucketListEntry {
    readonly name: string
}

/** 官方列举单页结果最小端口 */
export interface BucketListPage {
    readonly objects: readonly BucketListEntry[]
    readonly hasNext?: boolean
    readonly nextCursor?: string
}

/** 官方 { data, error } 返回结构 */
export type BucketResponse<T> =
    | { readonly data: T; readonly error: null }
    | { readonly data: null; readonly error: unknown }

/** 官方对象客户端（app.storage.from(bucket)）最小端口，便于注入与测试 */
export interface BucketFileClient {
    readonly createSignedUrl: (
        path: string,
        expiresIn: number,
        options?: { readonly download?: string | boolean },
    ) => Promise<BucketResponse<{ readonly fullSignedURL: string }>>
    readonly createSignedUrls: (
        paths: string[],
        expiresIn: number,
    ) => Promise<BucketResponse<readonly { readonly path: string; readonly fullSignedURL: string | null; readonly error: string | null }[]>>
    readonly exists: (path: string) => Promise<BucketResponse<boolean>>
    readonly info: (path: string) => Promise<BucketResponse<BucketRawObjectInfo>>
    readonly remove: (paths: string[]) => Promise<BucketResponse<readonly { readonly name?: string }[]>>
    readonly list: (
        path?: string,
        options?: { readonly limit?: number; readonly cursor?: string; readonly withDelimiter?: boolean },
    ) => Promise<BucketResponse<BucketListPage>>
}

/** 存储桶服务依赖的最小应用端口：只需 raw.storage.from(bucket) */
export interface BucketStorageApp {
    readonly raw: {
        readonly storage: {
            readonly from: (bucketId: string) => BucketFileClient
        }
    }
}

/** 服务配置 */
export interface BucketStorageServiceOptions {
    /** 目标桶 ID（Neo 环境 bucket） */
    readonly bucket: string
    /** 签名 URL 有效期下限（秒），默认 300 */
    readonly minSignedUrlSeconds?: number
    /** 签名 URL 有效期上限（秒），默认 900 */
    readonly maxSignedUrlSeconds?: number
}

/** 路径归属范围：对象路径必须位于 prefix 目录下 */
export interface StoragePathScope {
    readonly prefix: string
}

/** 单对象签名 URL 选项 */
export interface BucketSignedUrlOptions extends StoragePathScope {
    /** 有效期（秒），缺省取配置下限；必须在配置范围内 */
    readonly expiresIn?: number
    /** 触发浏览器下载；传字符串作为下载文件名 */
    readonly download?: string | boolean
}

/** 批量签名 URL 条目 */
export interface BucketSignedUrlEntry {
    readonly path: string
    readonly url: string | null
    readonly error: string | null
}

/** 批量签名 URL 选项 */
export interface BucketBatchSignedUrlOptions extends StoragePathScope {
    readonly expiresIn?: number
}

/** 列举选项 */
export interface BucketListOptions {
    /** 本次最多返回对象数，默认 1000，必须为正整数 */
    readonly maxObjects?: number
    /** 每页请求条数，默认 100，必须为正整数 */
    readonly pageSize?: number
}

/** 列举结果：isTruncated 为真表示达到上限仍有更多对象未遍历 */
export interface BucketListResult {
    readonly paths: readonly string[]
    readonly isTruncated: boolean
}

/** 孤儿清理选项 */
export interface OrphanCleanupOptions extends BucketListOptions {
    /** 扫描的目录前缀（必填，限定在归属范围内） */
    readonly prefix: string
    /** 引用判定：返回 true 表示对象仍被业务引用，不删除 */
    readonly isReferenced: (path: string) => boolean | Promise<boolean>
    /** 为真时只返回待删清单，不执行删除 */
    readonly dryRun?: boolean
}

/** 孤儿清理结果 */
export interface OrphanCleanupResult {
    readonly scanned: number
    readonly orphans: readonly string[]
    readonly deleted: readonly string[]
    readonly isTruncated: boolean
}

/** 清理上游错误文案：剔除控制字符并按码点截断，避免日志注入与超长内容 */
function cleanReason(value: string): string {
    let cleaned = ''
    for (const char of value) {
        const code = char.codePointAt(0) ?? 0
        const isControl = code <= 0x1f || code === 0x7f
        cleaned += isControl ? ' ' : char
    }
    const trimmed = cleaned.trim()
    const chars = Array.from(trimmed)
    return chars.length > MAX_REASON_LENGTH ? chars.slice(0, MAX_REASON_LENGTH).join('') : trimmed
}

/** 构造上游操作失败错误：保留脱敏后的官方原因，不回显桶名与路径 */
function operationFailure(code: string, action: string, error: unknown): CloudBaseSdkError {
    const reason = cleanReason(error instanceof Error ? error.message : typeof error === 'string' ? error : '')
    return new CloudBaseSdkError(code, 'storage', reason.length === 0 ? action : `${action}：${reason}`, { cause: error })
}

/** 读取可选数字字段 */
function readNumberOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 读取可选字符串字段 */
function readStringOrNull(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null
}

/** 校验正整数选项 */
function readPositiveInteger(value: unknown, fallback: number, label: string): number {
    const resolved = value ?? fallback
    if (typeof resolved !== 'number' || !Number.isInteger(resolved) || resolved <= 0) {
        throw new CloudBaseSdkError('STORAGE_CONFIG_INVALID', 'validation', `${label}必须是正整数`)
    }
    return resolved
}

/** 校验桶名：非空、无首尾空白、无斜杠与控制字符 */
function assertBucketName(bucket: string): string {
    if (bucket.length === 0 || bucket !== bucket.trim() || bucket.includes('/') || bucket.includes('\\') || hasControlCharacters(bucket)) {
        throw new CloudBaseSdkError('STORAGE_CONFIG_INVALID', 'validation', 'bucket 名称不合法')
    }
    return bucket
}

/** 存储桶服务 */
export class BucketStorageService {
    private readonly app: BucketStorageApp
    private readonly bucket: string
    private readonly minSignedUrlSeconds: number
    private readonly maxSignedUrlSeconds: number

    public constructor(app: BucketStorageApp, options: BucketStorageServiceOptions) {
        this.app = app
        this.bucket = assertBucketName(options.bucket)
        const min = options.minSignedUrlSeconds ?? DEFAULT_MIN_SIGNED_URL_SECONDS
        const max = options.maxSignedUrlSeconds ?? DEFAULT_MAX_SIGNED_URL_SECONDS
        if (!Number.isInteger(min) || !Number.isInteger(max) || min <= 0 || max < min) {
            throw new CloudBaseSdkError('STORAGE_CONFIG_INVALID', 'validation', '签名 URL 有效期范围不合法')
        }
        this.minSignedUrlSeconds = min
        this.maxSignedUrlSeconds = max
    }

    /** 取 bucket 对象客户端 */
    private files(): BucketFileClient {
        return this.app.raw.storage.from(this.bucket)
    }

    /** 解析签名有效期：缺省取配置下限，必须为范围内的整数秒 */
    private resolveExpiry(expiresIn: number | undefined): number {
        const value = expiresIn ?? this.minSignedUrlSeconds
        if (!Number.isInteger(value) || value < this.minSignedUrlSeconds || value > this.maxSignedUrlSeconds) {
            throw new CloudBaseSdkError(
                'STORAGE_INVALID_EXPIRY',
                'validation',
                `签名 URL 有效期必须是 ${String(this.minSignedUrlSeconds)}–${String(this.maxSignedUrlSeconds)} 秒的整数`,
            )
        }
        return value
    }

    /**
     * 生成单个对象的签名下载 URL。
     * @param path Bucket 内对象路径
     * @param options 归属前缀、有效期与下载选项
     * @returns 服务端拼好的完整签名 URL
     */
    async createSignedUrl(path: string, options: BucketSignedUrlOptions): Promise<string> {
        const objectPath = assertPathInPrefix(path, options.prefix)
        const expiresIn = this.resolveExpiry(options.expiresIn)
        const result = await this.files().createSignedUrl(
            objectPath,
            expiresIn,
            options.download === undefined ? undefined : { download: options.download },
        )
        if (result.data === null) {
            throw operationFailure('STORAGE_SIGNED_URL_FAILED', '获取签名 URL 失败', result.error)
        }
        return result.data.fullSignedURL
    }

    /**
     * 批量生成签名下载 URL：任一入参路径越权立即整体拒绝，不发起官方调用。
     * @param paths Bucket 内对象路径数组
     * @param options 归属前缀与有效期
     * @returns 与入参顺序一致的条目；单项失败由 url=null 与 error 表达
     */
    async createSignedUrls(paths: readonly string[], options: BucketBatchSignedUrlOptions): Promise<readonly BucketSignedUrlEntry[]> {
        const normalizedPaths = paths.map((path) => assertPathInPrefix(path, options.prefix))
        const expiresIn = this.resolveExpiry(options.expiresIn)
        if (normalizedPaths.length === 0) return []
        const result = await this.files().createSignedUrls(normalizedPaths, expiresIn)
        if (result.data === null) {
            throw operationFailure('STORAGE_SIGNED_URL_FAILED', '批量获取签名 URL 失败', result.error)
        }
        return result.data.map((item) => ({ path: item.path, url: item.fullSignedURL, error: item.error }))
    }

    /**
     * 判断对象是否存在。
     * @param path Bucket 内对象路径
     * @param scope 归属前缀
     */
    async exists(path: string, scope: StoragePathScope): Promise<boolean> {
        const objectPath = assertPathInPrefix(path, scope.prefix)
        const result = await this.files().exists(objectPath)
        if (result.data === null) {
            throw operationFailure('STORAGE_QUERY_FAILED', '查询对象是否存在失败', result.error)
        }
        return result.data
    }

    /**
     * 读取对象元信息（白名单字段）。
     * @param path Bucket 内对象路径
     * @param scope 归属前缀
     */
    async info(path: string, scope: StoragePathScope): Promise<BucketObjectInfo> {
        const objectPath = assertPathInPrefix(path, scope.prefix)
        const result = await this.files().info(objectPath)
        if (result.data === null) {
            throw operationFailure('STORAGE_QUERY_FAILED', '读取对象信息失败', result.error)
        }
        const raw = result.data
        return {
            path: objectPath,
            size: readNumberOrNull(raw.size),
            contentType: readStringOrNull(raw.contentType),
            etag: readStringOrNull(raw.etag),
            lastModified: readStringOrNull(raw.lastModified),
            createdAt: readStringOrNull(raw.createdAt),
        }
    }

    /**
     * 删除对象：全部路径先经归属校验；官方单次最多删除 100 个，SDK 内部自动分批。
     * @param paths Bucket 内对象路径数组
     * @param scope 归属前缀
     * @returns 成功删除的对象路径列表
     */
    async remove(paths: readonly string[], scope: StoragePathScope): Promise<readonly string[]> {
        if (paths.length === 0) return []
        const normalizedPaths = paths.map((path) => assertPathInPrefix(path, scope.prefix))
        const result = await this.files().remove(normalizedPaths)
        if (result.data === null) {
            throw operationFailure('STORAGE_REMOVE_FAILED', '删除对象失败', result.error)
        }
        const deleted: string[] = []
        for (const item of result.data) {
            if (typeof item.name === 'string' && item.name.length > 0) {
                deleted.push(item.name)
            }
        }
        return deleted
    }

    /**
     * 列举目录前缀下全部对象路径：游标分页遍历，达到 maxObjects 上限时停止并标记截断。
     * @param prefixPath 目录前缀（不含首尾斜杠，合法相对路径）
     * @param options 上限与页大小
     * @returns 对象路径（完整 key）与是否截断
     */
    async listPaths(prefixPath: string, options?: BucketListOptions): Promise<BucketListResult> {
        const prefix = normalizePrefix(prefixPath)
        const maxObjects = readPositiveInteger(options?.maxObjects, DEFAULT_LIST_MAX_OBJECTS, 'maxObjects ')
        const pageSize = readPositiveInteger(options?.pageSize, DEFAULT_LIST_PAGE_SIZE, 'pageSize ')
        const listPrefix = `${prefix}/`
        const paths: string[] = []
        let cursor: string | undefined
        for (;;) {
            const remaining = maxObjects - paths.length
            if (remaining <= 0) {
                return { paths, isTruncated: true }
            }
            const result = await this.files().list(listPrefix, {
                limit: Math.min(pageSize, remaining),
                withDelimiter: false,
                ...(cursor === undefined ? {} : { cursor }),
            })
            if (result.data === null) {
                throw operationFailure('STORAGE_LIST_FAILED', '列举对象失败', result.error)
            }
            const page = result.data
            for (const entry of page.objects) {
                if (typeof entry.name !== 'string' || entry.name.length === 0) {
                    throw new CloudBaseSdkError('STORAGE_RESPONSE_INVALID', 'storage', '列举对象响应缺少对象路径')
                }
                // 服务端返回的 name 为 Bucket 内完整路径，必须仍落在扫描前缀内，否则按异常响应拒绝
                const objectPath = assertPathInPrefix(entry.name, prefix)
                if (!paths.includes(objectPath)) {
                    paths.push(objectPath)
                }
                if (paths.length >= maxObjects && page.hasNext === true) {
                    return { paths, isTruncated: true }
                }
            }
            if (page.hasNext !== true) {
                return { paths, isTruncated: false }
            }
            if (typeof page.nextCursor !== 'string' || page.nextCursor.length === 0) {
                throw new CloudBaseSdkError('STORAGE_RESPONSE_INVALID', 'storage', '列举对象响应缺少 nextCursor')
            }
            if (page.nextCursor === cursor) {
                throw new CloudBaseSdkError('STORAGE_RESPONSE_INVALID', 'storage', '列举对象游标未推进')
            }
            cursor = page.nextCursor
        }
    }

    /**
     * 孤儿对象清理：扫描前缀下对象，经 isReferenced 判定未引用者后批量删除。
     * isReferenced 抛错时直接上抛且不执行删除；dryRun 只返回待删清单。
     * @param options 扫描前缀、引用判定、上限与 dryRun
     * @returns 扫描数、孤儿清单、已删除清单与是否截断
     */
    async cleanupOrphans(options: OrphanCleanupOptions): Promise<OrphanCleanupResult> {
        const listed = await this.listPaths(options.prefix, {
            ...(options.maxObjects === undefined ? {} : { maxObjects: options.maxObjects }),
            ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
        })
        const orphans: string[] = []
        for (const path of listed.paths) {
            const isReferenced = await options.isReferenced(path)
            if (!isReferenced) {
                orphans.push(path)
            }
        }
        const deleted = options.dryRun === true || orphans.length === 0
            ? []
            : await this.remove(orphans, { prefix: options.prefix })
        return { scanned: listed.paths.length, orphans, deleted, isTruncated: listed.isTruncated }
    }
}
