/**
 * 素材管理路由：临时素材、永久素材、图文素材、素材总数与图文内图片上传。
 * 复用约定：上传能力走 createCapabilityRoute 的 acceptsUpload，由共享层解码 base64；
 * 获取素材默认返回元信息，带 raw=1 时返回二进制。
 * 关键约束：上传体上限 6 MiB；获取永久素材的接口是 POST + media_id，参数必须放 JSON 体。
 */
import { createCapabilityRoute, createProxyGuards, type WechatRoute } from './shared'

/** 素材管理路由 */
export const materialRoutes: readonly WechatRoute[] = [
    createCapabilityRoute({
        method: 'POST',
        path: '/api/:account/media/temp',
        capability: 'media.uploadTemp',
        guards: createProxyGuards(),
        acceptsUpload: true,
    }),
    createCapabilityRoute({
        method: 'GET',
        path: '/api/:account/media/temp/:mediaId',
        capability: 'media.getTemp',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'mediaId', field: 'media_id' }],
    }),
    createCapabilityRoute({
        method: 'GET',
        path: '/api/:account/media/temp/:mediaId/hd',
        capability: 'media.getTempHd',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'mediaId', field: 'media_id' }],
    }),
    createCapabilityRoute({
        method: 'POST',
        path: '/api/:account/media/permanent',
        capability: 'media.uploadPermanent',
        guards: createProxyGuards(),
        acceptsUpload: true,
    }),
    createCapabilityRoute({ method: 'POST', path: '/api/:account/media/news', capability: 'media.addNews', guards: createProxyGuards() }),
    createCapabilityRoute({
        method: 'PUT',
        path: '/api/:account/media/news/:mediaId',
        capability: 'media.updateNews',
        guards: createProxyGuards(),
        pathParams: [{ param: 'mediaId', field: 'media_id' }],
    }),
    createCapabilityRoute({
        method: 'GET',
        path: '/api/:account/media/permanent/:mediaId',
        capability: 'media.getPermanent',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'mediaId', field: 'media_id' }],
    }),
    createCapabilityRoute({
        method: 'GET',
        path: '/api/:account/media/permanent',
        capability: 'media.batchGet',
        guards: createProxyGuards(),
        paramSource: 'query',
    }),
    createCapabilityRoute({
        method: 'DELETE',
        path: '/api/:account/media/permanent/:mediaId',
        capability: 'media.delete',
        guards: createProxyGuards(),
        paramSource: 'query',
        pathParams: [{ param: 'mediaId', field: 'media_id' }],
    }),
    createCapabilityRoute({ method: 'GET', path: '/api/:account/media/count', capability: 'media.count', guards: createProxyGuards(), paramSource: 'none' }),
    createCapabilityRoute({
        method: 'POST',
        path: '/api/:account/media/uploadimg',
        capability: 'media.uploadImg',
        guards: createProxyGuards(),
        acceptsUpload: true,
    }),
]
