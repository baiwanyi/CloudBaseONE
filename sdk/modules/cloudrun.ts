/**
 * CloudBase 云托管服务：服务部署与基于云数据库的托管服务信息查询。
 * 复用约定：通过 CloudBaseApp 获取底层能力，查询统一走 NoSQL 服务，避免直连管理 API。
 * 关键约束：回滚为占位能力（抛错提示）；部署参数须完整，服务查询失败降级为空值。
 */
import { DatabaseService } from './database/service'
import type { CloudBaseApp } from '../core'
import { CloudBaseSdkError, invokeMethod, isNotFoundErrorCode, isRecord, withRetry } from '../core'

/** 部署参数 */
export interface CloudRunDeployParams {
    serviceName: string
    dockerImage: string
    spec?: string
    minInstances?: number
    maxInstances?: number
}

/** 服务摘要信息 */
export interface CloudRunServiceInfo {
    name: string
    status?: string
    serviceUrl?: string
    [key: string]: unknown
}

/** 云托管服务门面 */
export class CloudRunService {
    private readonly app: CloudBaseApp
    private readonly database: DatabaseService

    constructor(app: CloudBaseApp) {
        this.app = app
        this.database = new DatabaseService(app)
    }

    /**
     * 部署云托管服务。
     * @param params 服务名、镜像地址与可选实例规格
     * @returns 部署结果（含服务 URL）
     */
    async deploy(params: CloudRunDeployParams): Promise<{ serviceUrl?: string }> {
        const raw: Record<string, unknown> = isRecord(this.app.raw) ? this.app.raw : {}
        const result: unknown = await withRetry(() => Promise.resolve(invokeMethod(raw, 'callContainer', [{
            name: params.serviceName,
            method: 'POST',
            path: '/deploy',
            data: {
                dockerImage: params.dockerImage,
                ...(params.spec ? { spec: params.spec } : {}),
                ...(params.minInstances !== undefined ? { minInstances: params.minInstances } : {}),
                ...(params.maxInstances !== undefined ? { maxInstances: params.maxInstances } : {}),
            },
        }], { code: 'CLOUDRUN_UNAVAILABLE', category: 'functions' })))
        const url = isRecord(result) && typeof result['serviceUrl'] === 'string' ? result['serviceUrl'] : undefined
        return url ? { serviceUrl: url } : {}
    }

    /** 列出已登记的云托管服务；集合不存在降级为空数组，其他错误上抛 */
    async listServices(): Promise<CloudRunServiceInfo[]> {
        try {
            const result = await this.database.collection('cloudrun_services').get()
            return result.data.filter(isRecord).map(toServiceInfo)
        } catch (error) {
            if (isNotFoundErrorCode(error)) return []
            throw error
        }
    }

    /** 查询单个服务；集合不存在或无匹配返回 null，其他错误上抛 */
    async getService(name: string): Promise<CloudRunServiceInfo | null> {
        try {
            const result = await this.database.collection('cloudrun_services').where({ name }).limit(1).get()
            const first = result.data[0]
            return first ? toServiceInfo(first) : null
        } catch (error) {
            if (isNotFoundErrorCode(error)) return null
            throw error
        }
    }

    /** 回滚到指定版本：当前 SDK 未提供官方能力，明确抛错 */
    rollback(): Promise<never> {
        return Promise.reject(
            new CloudBaseSdkError('CLOUDRUN_ROLLBACK_UNSUPPORTED', 'functions', '当前 SDK 不支持回滚，请在控制台操作'),
        )
    }
}

/** 从记录收窄为服务信息 */
function toServiceInfo(record: Record<string, unknown>): CloudRunServiceInfo {
    const name = record['name']
    return {
        ...record,
        name: typeof name === 'string' ? name : '',
        status: typeof record['status'] === 'string' ? record['status'] : undefined,
        serviceUrl: typeof record['serviceUrl'] === 'string' ? record['serviceUrl'] : undefined,
    }
}
