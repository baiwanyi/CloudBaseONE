/**
 * 云存储官方结果归一：临时链接收集与删除结果判定。
 * 复用约定：仅接受 unknown 入参并用守卫收窄，失败统一抛 CloudBaseSdkError。
 * 关键约束：结果缺失某文件时不视为成功；顶层错误码优先于逐项结果。
 */
import type { StorageRemoveResult } from './types'
import { CloudBaseSdkError, isRecord, readString } from '../../core'

/** 从官方 getTempFileURL 结果收集 fileID → URL 映射 */
export function collectTempUrls(fileList: unknown): Map<string, string> {
    const urls = new Map<string, string>()
    if (!Array.isArray(fileList)) return urls
    for (const item of fileList) {
        if (!isRecord(item)) continue
        const fileID = readString(item, 'fileID')
        const url = item['tempFileURL'] ?? item['download_url']
        if (fileID !== undefined && typeof url === 'string' && url !== '') urls.set(fileID, url)
    }
    return urls
}

/** 从官方 deleteFile 结果归一删除结果，顶层错误或部分失败时抛错 */
export function normalizeRemoveResult(fileIDs: readonly string[], result: unknown): StorageRemoveResult {
    const topLevelCode = readString(result, 'code')
    if (topLevelCode !== undefined && topLevelCode !== '') {
        throw new CloudBaseSdkError(
            topLevelCode, 'storage',
            readString(result, 'message') ?? '批量删除被拒绝',
        )
    }
    const entries = new Map<string, Record<string, unknown>>()
    const rawList = isRecord(result) ? result['fileList'] : undefined
    if (Array.isArray(rawList)) {
        for (const item of rawList) {
            if (isRecord(item)) {
                const fileID = readString(item, 'fileID')
                if (fileID !== undefined) entries.set(fileID, item)
            }
        }
    }
    const items = fileIDs.map((fileID) => {
        const entry = entries.get(fileID)
        if (entry === undefined) return { fileID, success: false, code: 'STORAGE_REMOVE_NO_RESULT' }
        const code = readString(entry, 'code')
        const message = readString(entry, 'message')
        const isSuccess = code === undefined || code === ''
        return {
            fileID,
            success: isSuccess,
            ...(isSuccess ? {} : { code }),
            ...(message === undefined ? {} : { message }),
        }
    })
    const failedItems = items.filter((item) => !item.success)
    if (failedItems.length > 0) {
        throw new CloudBaseSdkError(
            'STORAGE_REMOVE_PARTIAL', 'storage',
            `删除失败 ${String(failedItems.length)} 个文件`,
            { cause: failedItems },
        )
    }
    return { items, succeeded: items.length, failed: 0 }
}
