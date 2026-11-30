/**
 * 错误码工具统一出口：查询、分类与可读文案。
 * 复用约定：与内核 CloudBaseSdkError 配合使用，前者处理异常流，本模块处理错误码展示。
 * 关键约束：查询结果为副本，外部修改不会污染内置数据表。
 */
export {
    getErrorCategory,
    getErrorCode,
    getErrorMessage,
    getErrorsByCategory,
    isRetryableErrorCode,
    listErrorCategories,
    searchErrorCodes,
} from './codes'
export type { ErrorCodeEntry } from './codes'
