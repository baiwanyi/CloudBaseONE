/**
 * 云存储对象路径校验：规范化存储桶内对象路径与归属前缀，阻止目录穿越与跨前缀访问。
 * 复用约定：纯函数，BucketStorageService 在调用官方存储 API 前统一经 assertPathInPrefix 校验；
 * 错误统一为 CloudBaseSdkError（STORAGE_INVALID_PATH / STORAGE_PATH_FORBIDDEN）。
 * 关键约束：拒绝空路径、首尾斜杠、反斜杠、空段、`.` / `..` 段、控制字符与编码分隔符穿越；
 * 归属判断要求路径以「前缀/」开头，空前缀不表示允许全部，防止配置缺失放宽权限。
 */
import { CloudBaseSdkError } from '../../core'

/** 判断字符串是否含控制字符：逐字符检查 C0 与 DEL，避免使用含控制字符范围的正则 */
export function hasControlCharacters(value: string): boolean {
    for (const char of value) {
        const code = char.codePointAt(0) ?? 0
        if (code <= 0x1f || code === 0x7f) return true
    }
    return false
}

/** 构造路径非法错误 */
function invalidPath(label: string): CloudBaseSdkError {
    return new CloudBaseSdkError('STORAGE_INVALID_PATH', 'validation', `${label}不合法`)
}

/**
 * 校验相对路径：非空、首尾无斜杠、无空段/点段/反斜杠/控制字符，拒绝编码后的分隔符或点段穿越。
 * @param value 待校验路径
 * @param label 错误文案中的字段名
 * @returns 原路径
 */
function assertSafeRelativePath(value: string, label: string): string {
    if (value.length === 0 || value.trim().length === 0) {
        throw invalidPath(label)
    }
    if (value.startsWith('/') || value.endsWith('/')) {
        throw invalidPath(label)
    }
    if (value.includes('\\') || hasControlCharacters(value)) {
        throw invalidPath(label)
    }
    for (const segment of value.split('/')) {
        if (segment.length === 0 || segment === '.' || segment === '..') {
            throw invalidPath(label)
        }
    }
    if (value.includes('%')) {
        let decoded: string
        try {
            decoded = decodeURIComponent(value)
        } catch {
            throw invalidPath(label)
        }
        // 编码后引入路径分隔符或点段视为穿越尝试；编码后的普通字面量（如中文）不受影响
        const isSeparatorIntroduced = decoded.includes('/') || decoded.includes('\\')
        const isDotSegmentIntroduced = decoded.split('/').some((segment) => segment === '.' || segment === '..')
        if (decoded !== value && (isSeparatorIntroduced || isDotSegmentIntroduced)) {
            throw invalidPath(label)
        }
    }
    return value
}

/**
 * 校验并返回 Bucket 内对象相对路径。
 * @param path Bucket 内相对路径（如 families/<familyId>/tasks/<file>.jpg）
 * @returns 原路径
 */
export function assertObjectPath(path: string): string {
    return assertSafeRelativePath(path, '对象路径')
}

/**
 * 规范化归属前缀：允许一个结尾斜杠，去掉后校验其余部分；不允许前导斜杠、空段与点段。
 * @param prefix 归属前缀（如 families/<familyId> 或 families/<familyId>/）
 * @returns 去掉结尾斜杠的前缀
 */
export function normalizePrefix(prefix: string): string {
    const withoutTrailing = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
    return assertSafeRelativePath(withoutTrailing, '归属前缀')
}

/**
 * 断言对象路径位于归属前缀内，返回原对象路径。
 * @param path Bucket 内对象相对路径
 * @param prefix 归属前缀（不允许为空）
 * @returns 原对象路径
 * @throws CloudBaseSdkError 路径或前缀非法抛 STORAGE_INVALID_PATH；跨前缀抛 STORAGE_PATH_FORBIDDEN
 */
export function assertPathInPrefix(path: string, prefix: string): string {
    const normalizedPrefix = normalizePrefix(prefix)
    const normalizedPath = assertObjectPath(path)
    if (!normalizedPath.startsWith(`${normalizedPrefix}/`)) {
        throw new CloudBaseSdkError('STORAGE_PATH_FORBIDDEN', 'permission', '对象路径不在允许的归属前缀范围内')
    }
    return normalizedPath
}
