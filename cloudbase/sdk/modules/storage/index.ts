/**
 * 云存储模块统一出口：存储服务门面与安全校验工具。
 * 复用约定：业务层统一通过 StorageService 访问存储，安全配置经 configureSecurity 注入。
 * 关键约束：guard 工具为纯函数，可在服务外独立预校验上传参数。
 */
export { StorageService } from './service'
export {
    resolveUploadMeta,
    sanitizePresignExpiry,
    validateExtension,
    validateFileSize,
    validateMimeType,
    validateUploadParams,
    validateUploadPath,
} from './guard'
