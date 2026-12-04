/**
 * 云存储模块统一出口：安全上传、样式显示与文件删除。
 * 复用约定：base64 校验、样式编译、服务门面各自独立，消费端按需导入。
 * 关键约束：服务端安全规则是最终权限边界，前端校验仅提供便捷与即时反馈。
 */
export { StorageService, readFileID } from './service'
export { detectImageMime, isBase64ImageInput, parseBase64Image } from './base64'
export type { ParsedBase64Image } from './base64'
export { resolveStorageConfig } from './config'
export type { ResolvedStorageConfig } from './config'
export { collectTempUrls, normalizeRemoveResult } from './result'
export { applyImageStyle, buildImageStyle } from './style'
export { IMAGE_FORMATS, IMAGE_GRAVITIES } from './types'
export type * from './types'
