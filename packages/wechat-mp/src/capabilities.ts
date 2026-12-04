/**
 * 微信能力白名单：一项能力对应一个官方接口路径与调用方式，是代理面唯一的路径来源。
 * 复用约定：调用方只传能力名与参数，URL 由 client 按本表拼接；新增接口只改本表。
 * 关键约束：路径与域名不得由请求参数决定（防 SSRF 与开放代理）；requiresToken 决定是否注入凭据。
 */
import type { CapabilitySpec } from './types'

/** 能力表：键为稳定能力名，值为接口声明 */
const CAPABILITY_TABLE = {
    'token.stable': { method: 'POST', path: '/cgi-bin/stable_token', body: 'json', requiresToken: false, credential: true, description: '获取稳定版接口调用凭据' },
    'token.normal': { method: 'GET', path: '/cgi-bin/token', body: 'query', requiresToken: false, credential: true, description: '获取普通接口调用凭据' },

    'menu.create': { method: 'POST', path: '/cgi-bin/menu/create', body: 'json', requiresToken: true, description: '创建自定义菜单' },
    'menu.get': { method: 'GET', path: '/cgi-bin/menu/get', body: 'none', requiresToken: true, description: '查询自定义菜单' },
    'menu.delete': { method: 'GET', path: '/cgi-bin/menu/delete', body: 'none', requiresToken: true, description: '删除自定义菜单' },
    'menu.addConditional': { method: 'POST', path: '/cgi-bin/menu/addconditional', body: 'json', requiresToken: true, description: '创建个性化菜单' },
    'menu.delConditional': { method: 'POST', path: '/cgi-bin/menu/delconditional', body: 'json', requiresToken: true, description: '删除个性化菜单' },
    'menu.tryMatch': { method: 'POST', path: '/cgi-bin/menu/trymatch', body: 'json', requiresToken: true, description: '测试个性化菜单匹配结果' },
    'menu.current': { method: 'GET', path: '/cgi-bin/get_current_selfmenu_info', body: 'none', requiresToken: true, description: '查询自定义菜单配置' },

    'message.custom.send': { method: 'POST', path: '/cgi-bin/message/custom/send', body: 'json', requiresToken: true, description: '发送客服消息' },
    'message.custom.typing': { method: 'POST', path: '/cgi-bin/message/custom/typing', body: 'json', requiresToken: true, description: '发送客服输入状态' },
    'message.custom.records': { method: 'GET', path: '/customservice/getrecord', body: 'query', requiresToken: true, description: '查询客服消息记录' },
    'message.mass.sendAll': { method: 'POST', path: '/cgi-bin/message/mass/sendall', body: 'json', requiresToken: true, description: '按标签群发消息' },
    'message.mass.send': { method: 'POST', path: '/cgi-bin/message/mass/send', body: 'json', requiresToken: true, description: '按 OpenID 列表群发消息' },
    'message.mass.preview': { method: 'POST', path: '/cgi-bin/message/mass/preview', body: 'json', requiresToken: true, description: '预览群发消息' },
    'message.mass.get': { method: 'POST', path: '/cgi-bin/message/mass/get', body: 'json', requiresToken: true, description: '查询群发消息状态' },
    'message.mass.delete': { method: 'POST', path: '/cgi-bin/message/mass/delete', body: 'json', requiresToken: true, description: '删除群发消息' },
    'message.template.send': { method: 'POST', path: '/cgi-bin/message/template/send', body: 'json', requiresToken: true, description: '发送模板消息' },
    'message.template.list': { method: 'GET', path: '/cgi-bin/message/template/get_all_private_template', body: 'none', requiresToken: true, description: '获取私有模板列表' },
    'message.template.delete': { method: 'POST', path: '/cgi-bin/message/template/del_private_template', body: 'json', requiresToken: true, description: '删除私有模板' },
    'message.template.subscribe': { method: 'POST', path: '/cgi-bin/message/template/subscribe', body: 'json', requiresToken: true, description: '发送一次性订阅消息' },
    'message.mass.speed.get': { method: 'GET', path: '/cgi-bin/message/mass/speed/get', body: 'none', requiresToken: true, description: '查询群发消息发送速度' },
    'message.mass.speed.set': { method: 'POST', path: '/cgi-bin/message/mass/speed/set', body: 'json', requiresToken: true, description: '设置群发消息发送速度' },

    'media.uploadTemp': { method: 'POST', path: '/cgi-bin/media/upload', body: 'multipart', requiresToken: true, description: '上传临时素材' },
    'media.getTemp': { method: 'GET', path: '/cgi-bin/media/get', body: 'query', requiresToken: true, raw: true, description: '获取临时素材' },
    'media.getTempHd': { method: 'GET', path: '/cgi-bin/media/get/jssdk', body: 'query', requiresToken: true, raw: true, description: '获取高清语音素材' },
    'media.uploadPermanent': { method: 'POST', path: '/cgi-bin/material/add_material', body: 'multipart', requiresToken: true, description: '新增永久素材' },
    'media.addNews': { method: 'POST', path: '/cgi-bin/material/add_news', body: 'json', requiresToken: true, description: '新增永久图文素材' },
    'media.updateNews': { method: 'POST', path: '/cgi-bin/material/update_news', body: 'json', requiresToken: true, description: '修改永久图文素材' },
    'media.getPermanent': { method: 'POST', path: '/cgi-bin/material/get_material', body: 'json', requiresToken: true, raw: true, description: '获取永久素材' },
    'media.batchGet': { method: 'POST', path: '/cgi-bin/material/batchget_material', body: 'json', requiresToken: true, description: '批量获取永久素材' },
    'media.delete': { method: 'POST', path: '/cgi-bin/material/del_material', body: 'json', requiresToken: true, description: '删除永久素材' },
    'media.count': { method: 'GET', path: '/cgi-bin/material/get_materialcount', body: 'none', requiresToken: true, description: '获取素材总数' },
    'media.uploadImg': { method: 'POST', path: '/cgi-bin/media/uploadimg', body: 'multipart', requiresToken: true, description: '上传图文消息内的图片' },

    'comment.open': { method: 'POST', path: '/cgi-bin/comment/open', body: 'json', requiresToken: true, description: '打开文章评论' },
    'comment.close': { method: 'POST', path: '/cgi-bin/comment/close', body: 'json', requiresToken: true, description: '关闭文章评论' },
    'comment.list': { method: 'POST', path: '/cgi-bin/comment/list', body: 'json', requiresToken: true, description: '查看文章评论' },
    'comment.mark': { method: 'POST', path: '/cgi-bin/comment/markelect', body: 'json', requiresToken: true, description: '标记评论为精选' },
    'comment.unmark': { method: 'POST', path: '/cgi-bin/comment/unmarkelect', body: 'json', requiresToken: true, description: '取消评论精选' },
    'comment.delete': { method: 'POST', path: '/cgi-bin/comment/delete', body: 'json', requiresToken: true, description: '删除评论' },
    'comment.reply.add': { method: 'POST', path: '/cgi-bin/comment/reply/add', body: 'json', requiresToken: true, description: '回复评论' },
    'comment.reply.delete': { method: 'POST', path: '/cgi-bin/comment/reply/delete', body: 'json', requiresToken: true, description: '删除回复' },

    'draft.add': { method: 'POST', path: '/cgi-bin/draft/add', body: 'json', requiresToken: true, description: '新增草稿' },
    'draft.update': { method: 'POST', path: '/cgi-bin/draft/update', body: 'json', requiresToken: true, description: '修改草稿' },
    'draft.get': { method: 'POST', path: '/cgi-bin/draft/get', body: 'json', requiresToken: true, description: '获取草稿详情' },
    'draft.delete': { method: 'POST', path: '/cgi-bin/draft/delete', body: 'json', requiresToken: true, description: '删除草稿' },
    'draft.batchGet': { method: 'POST', path: '/cgi-bin/draft/batchget', body: 'json', requiresToken: true, description: '批量获取草稿' },
    'draft.count': { method: 'GET', path: '/cgi-bin/draft/count', body: 'none', requiresToken: true, description: '获取草稿总数' },

    'publish.submit': { method: 'POST', path: '/cgi-bin/freepublish/submit', body: 'json', requiresToken: true, description: '发布草稿' },
    'publish.get': { method: 'POST', path: '/cgi-bin/freepublish/get', body: 'json', requiresToken: true, description: '查询发布状态' },
    'publish.delete': { method: 'POST', path: '/cgi-bin/freepublish/delete', body: 'json', requiresToken: true, description: '删除已发布文章' },
    'publish.batchGet': { method: 'POST', path: '/cgi-bin/freepublish/batchget', body: 'json', requiresToken: true, description: '批量获取已发布文章' },
    'publish.article': { method: 'GET', path: '/cgi-bin/freepublish/getarticle', body: 'query', requiresToken: true, description: '获取已发布文章详情' },

    'user.list': { method: 'GET', path: '/cgi-bin/user/get', body: 'query', requiresToken: true, description: '获取用户列表' },
    'user.info': { method: 'GET', path: '/cgi-bin/user/info', body: 'query', requiresToken: true, description: '获取用户基本信息' },
    'user.infoBatch': { method: 'POST', path: '/cgi-bin/user/info/batchget', body: 'json', requiresToken: true, description: '批量获取用户信息' },
    'user.remark': { method: 'POST', path: '/cgi-bin/user/info/updateremark', body: 'json', requiresToken: true, description: '设置用户备注名' },
    'tag.list': { method: 'GET', path: '/cgi-bin/tags/get', body: 'none', requiresToken: true, description: '获取标签列表' },
    'tag.create': { method: 'POST', path: '/cgi-bin/tags/create', body: 'json', requiresToken: true, description: '创建标签' },
    'tag.update': { method: 'POST', path: '/cgi-bin/tags/update', body: 'json', requiresToken: true, description: '编辑标签' },
    'tag.delete': { method: 'POST', path: '/cgi-bin/tags/delete', body: 'json', requiresToken: true, description: '删除标签' },
    'tag.users': { method: 'POST', path: '/cgi-bin/user/tag/get', body: 'json', requiresToken: true, description: '获取标签下用户' },
    'tag.batchTag': { method: 'POST', path: '/cgi-bin/tags/members/batchtagging', body: 'json', requiresToken: true, description: '批量为用户打标签' },
    'tag.batchUnTag': { method: 'POST', path: '/cgi-bin/tags/members/batchuntagging', body: 'json', requiresToken: true, description: '批量取消用户标签' },
    'tag.userTags': { method: 'POST', path: '/cgi-bin/tags/getidlist', body: 'json', requiresToken: true, description: '获取用户标签列表' },
    'blacklist.list': { method: 'POST', path: '/cgi-bin/tags/members/getblacklist', body: 'json', requiresToken: true, description: '获取黑名单列表' },
    'blacklist.add': { method: 'POST', path: '/cgi-bin/tags/members/batchblacklist', body: 'json', requiresToken: true, description: '批量拉黑用户' },
    'blacklist.remove': { method: 'POST', path: '/cgi-bin/tags/members/batchunblacklist', body: 'json', requiresToken: true, description: '批量取消拉黑' },

    'datacube.users.summary': { method: 'POST', path: '/datacube/getusersummary', body: 'json', requiresToken: true, description: '用户增减数据' },
    'datacube.users.cumulate': { method: 'POST', path: '/datacube/getusercumulate', body: 'json', requiresToken: true, description: '累计用户数据' },
    'datacube.articles.summary': { method: 'POST', path: '/datacube/getarticlesummary', body: 'json', requiresToken: true, description: '图文群发每日数据' },
    'datacube.articles.total': { method: 'POST', path: '/datacube/getarticletotal', body: 'json', requiresToken: true, description: '图文群发总数据' },
    'datacube.read': { method: 'POST', path: '/datacube/getuserread', body: 'json', requiresToken: true, description: '图文统计数据' },
    'datacube.read.hour': { method: 'POST', path: '/datacube/getuserreadhour', body: 'json', requiresToken: true, description: '图文统计分时数据' },
    'datacube.share': { method: 'POST', path: '/datacube/getusershare', body: 'json', requiresToken: true, description: '图文分享数据' },
    'datacube.share.hour': { method: 'POST', path: '/datacube/getusersharehour', body: 'json', requiresToken: true, description: '图文分享分时数据' },
    'datacube.upstream.msg': { method: 'POST', path: '/datacube/getupstreammsg', body: 'json', requiresToken: true, description: '消息发送数据' },
    'datacube.upstream.msgHour': { method: 'POST', path: '/datacube/getupstreammsghour', body: 'json', requiresToken: true, description: '消息发送分时数据' },
    'datacube.upstream.msgWeek': { method: 'POST', path: '/datacube/getupstreammsgweek', body: 'json', requiresToken: true, description: '消息发送周数据' },
    'datacube.upstream.msgMonth': { method: 'POST', path: '/datacube/getupstreammsgmonth', body: 'json', requiresToken: true, description: '消息发送月数据' },
    'datacube.upstream.dist': { method: 'POST', path: '/datacube/getupstreammsgdist', body: 'json', requiresToken: true, description: '消息发送分布数据' },
    'datacube.upstream.distWeek': { method: 'POST', path: '/datacube/getupstreammsgdistweek', body: 'json', requiresToken: true, description: '消息发送分布周数据' },
    'datacube.upstream.distMonth': { method: 'POST', path: '/datacube/getupstreammsgdistmonth', body: 'json', requiresToken: true, description: '消息发送分布月数据' },
    'datacube.interfaces': { method: 'POST', path: '/datacube/getinterfacesummary', body: 'json', requiresToken: true, description: '接口分析数据' },
    'datacube.interfaces.hour': { method: 'POST', path: '/datacube/getinterfacesummaryhour', body: 'json', requiresToken: true, description: '接口分析分时数据' },

    'qrcode.create': { method: 'POST', path: '/cgi-bin/qrcode/create', body: 'json', requiresToken: true, description: '创建二维码' },
    'qrcode.show': { method: 'GET', path: '/cgi-bin/showqrcode', body: 'query', requiresToken: false, raw: true, description: '通过 ticket 换取二维码图片' },
    'shorturl.create': { method: 'POST', path: '/cgi-bin/shorturl', body: 'json', requiresToken: true, description: '长链接转短链接' },
    'ticket.jsapi': { method: 'GET', path: '/cgi-bin/ticket/getticket', body: 'query', requiresToken: true, credential: true, description: '获取 jsapi_ticket' },
    'system.callbackIp': { method: 'GET', path: '/cgi-bin/getcallbackip', body: 'none', requiresToken: true, description: '获取微信服务器 IP 列表' },
    'quota.clear': { method: 'POST', path: '/cgi-bin/clear_quota', body: 'json', requiresToken: true, description: '清空接口调用频次' },
    'autoreply.current': { method: 'GET', path: '/cgi-bin/get_current_autoreply_info', body: 'none', requiresToken: true, description: '获取自动回复规则' },
} as const satisfies Record<string, CapabilitySpec>

/** 能力名联合类型：代理面只接受该联合中的键 */
export type CapabilityName = keyof typeof CAPABILITY_TABLE

/** 全部能力名：用于文档与自检 */
export function listCapabilityNames(): readonly CapabilityName[] {
    return Object.keys(CAPABILITY_TABLE) as CapabilityName[]
}

/** 按名称取能力声明：未登记返回 null，绝不按调用方提供的路径透传 */
export function getCapability(name: string): CapabilitySpec | null {
    if (!Object.prototype.hasOwnProperty.call(CAPABILITY_TABLE, name)) return null
    return CAPABILITY_TABLE[name as CapabilityName]
}

/** 类型守卫：把外部字符串收窄为能力名，供路由在调用前校验 */
export function isCapabilityName(name: string): name is CapabilityName {
    return Object.prototype.hasOwnProperty.call(CAPABILITY_TABLE, name)
}
