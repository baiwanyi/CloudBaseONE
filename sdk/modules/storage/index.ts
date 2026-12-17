/**
 * 云存储模块统一出口：安全上传、样式显示、文件删除与 Bucket 存储桶服务。
 * 复用约定：base64 校验、样式编译、路径归属校验、服务门面各自独立，消费端按需导入。
 * 关键约束：存储桶操作前必须经 assertPathInPrefix 校验归属前缀；服务端安全规则/RLS 是最终权限边界。
 */
export { BucketStorageService } from './bucket-service'
export type {
    BucketBatchSignedUrlOptions,
    BucketFileClient,
    BucketListEntry,
    BucketListOptions,
    BucketListPage,
    BucketListResult,
    BucketObjectInfo,
    BucketRawObjectInfo,
    BucketResponse,
    BucketSignedUrlEntry,
    BucketSignedUrlOptions,
    BucketStorageApp,
    BucketStorageServiceOptions,
    OrphanCleanupOptions,
    OrphanCleanupResult,
    StoragePathScope,
} from './bucket-service'
export { assertObjectPath, assertPathInPrefix, normalizePrefix } from './path'
export { StorageService, readFileID } from './service'
export { detectImageMime, isBase64ImageInput, parseBase64Image } from './base64'
export type { ParsedBase64Image } from './base64'
export { resolveStorageConfig } from './config'
export type { ResolvedStorageConfig } from './config'
export { collectTempUrls, normalizeRemoveResult } from './result'
export { applyImageStyle, buildImageStyle } from './style'
export { IMAGE_FORMATS, IMAGE_GRAVITIES } from './types'
export type * from './types'
