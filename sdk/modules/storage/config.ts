/**
 * 云存储服务配置：默认值合并与运行期校验。
 * 复用约定：纯函数，构造服务时调用一次；ResolvedStorageConfig 为构造后的稳定契约。
 * 关键约束：pathPrefix 与 authErrorCode 必须符合白名单，非法配置早失败。
 */
import type { StorageServiceConfig } from './types'
import { CloudBaseSdkError } from '../../core'

/** 归一化后的服务配置 */
export interface ResolvedStorageConfig {
    pathPrefix: string
    maxFileSize: number
    maxExpiry: number
    requireAuth: boolean
    authErrorCode: string
    allowedMimeTypes: readonly string[]
}

/** 默认配置 */
const DEFAULT_CONFIG = {
    pathPrefix: 'uploads',
    maxFileSize: 10 * 1024 * 1024,
    maxExpiry: 900,
    requireAuth: true,
    authErrorCode: 'STORAGE_AUTH_REQUIRED',
} as const

/** 默认允许的 MIME 类型 */
const DEFAULT_ALLOWED_MIME = [
    'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp',
    'application/pdf', 'text/plain',
] as const

/** 权限错误码白名单：避免任意字符串被当作稳定业务码 */
const AUTH_ERROR_CODE_PATTERN = /^STORAGE_[A-Z][A-Z0-9_]*$/u

/** 路径前缀白名单：字母数字、下划线、连字符，斜杠分隔目录 */
const PATH_PREFIX_PATTERN = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/u

/** 合并默认值并校验配置，非法配置抛 STORAGE_CONFIG_INVALID */
export function resolveStorageConfig(config: StorageServiceConfig = {}): ResolvedStorageConfig {
    if (config.authErrorCode !== undefined && !AUTH_ERROR_CODE_PATTERN.test(config.authErrorCode)) {
        throw new CloudBaseSdkError(
            'STORAGE_CONFIG_INVALID', 'validation', 'authErrorCode 必须符合 STORAGE_[A-Z0-9_]+ 格式',
        )
    }
    if (config.pathPrefix !== undefined && !PATH_PREFIX_PATTERN.test(config.pathPrefix)) {
        throw new CloudBaseSdkError(
            'STORAGE_CONFIG_INVALID', 'validation', 'pathPrefix 只能包含字母数字、下划线、连字符与斜杠',
        )
    }
    return {
        pathPrefix: config.pathPrefix ?? DEFAULT_CONFIG.pathPrefix,
        maxFileSize: config.maxFileSize ?? DEFAULT_CONFIG.maxFileSize,
        maxExpiry: config.maxExpiry ?? DEFAULT_CONFIG.maxExpiry,
        requireAuth: config.requireAuth ?? DEFAULT_CONFIG.requireAuth,
        authErrorCode: config.authErrorCode ?? DEFAULT_CONFIG.authErrorCode,
        allowedMimeTypes: config.allowedMimeTypes ?? [...DEFAULT_ALLOWED_MIME],
    }
}
