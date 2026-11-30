/**
 * 动作清单快照（自动生成，勿手改）：由 scripts/build-functions.mjs 从 wechat/lib/actions.ts 生成。
 * 复用约定：其它云函数需要动作清单或数量时读本文件，不直接 import wechat 模块。
 * 关键约束：只含动作名与方法，不含上游路径与规则细节；改动作表后重新构建即同步。
 */

/** 单条动作快照 */
export interface ActionSnapshot {
    readonly name: string
    readonly method: 'GET' | 'POST'
}

/** 全部已登记动作：按名称升序，冻结后不可变 */
export const ACTION_MANIFEST: readonly ActionSnapshot[] = Object.freeze([
    { name: 'base.callbackcheck', method: 'POST' },
    { name: 'base.getapidomainip', method: 'GET' },
    { name: 'base.getcallbackip', method: 'GET' },
    { name: 'comment.close', method: 'POST' },
    { name: 'comment.delete', method: 'POST' },
    { name: 'comment.list', method: 'POST' },
    { name: 'comment.markelect', method: 'POST' },
    { name: 'comment.open', method: 'POST' },
    { name: 'comment.reply.add', method: 'POST' },
    { name: 'comment.reply.delete', method: 'POST' },
    { name: 'comment.unmarkelect', method: 'POST' },
    { name: 'datacube.getarticleread', method: 'POST' },
    { name: 'datacube.getarticleshare', method: 'POST' },
    { name: 'datacube.getarticlesummary', method: 'POST' },
    { name: 'datacube.getarticletotal', method: 'POST' },
    { name: 'datacube.getarticletotaldetail', method: 'POST' },
    { name: 'datacube.getbizsummary', method: 'POST' },
    { name: 'datacube.getinterfacesummary', method: 'POST' },
    { name: 'datacube.getinterfacesummaryhour', method: 'POST' },
    { name: 'datacube.getupstreammsg', method: 'POST' },
    { name: 'datacube.getupstreammsgdist', method: 'POST' },
    { name: 'datacube.getupstreammsgdistmonth', method: 'POST' },
    { name: 'datacube.getupstreammsgdistweek', method: 'POST' },
    { name: 'datacube.getupstreammsghour', method: 'POST' },
    { name: 'datacube.getupstreammsgmonth', method: 'POST' },
    { name: 'datacube.getupstreammsgweek', method: 'POST' },
    { name: 'datacube.getusercumulate', method: 'POST' },
    { name: 'datacube.getuserread', method: 'POST' },
    { name: 'datacube.getuserreadhour', method: 'POST' },
    { name: 'datacube.getusershare', method: 'POST' },
    { name: 'datacube.getusersharehour', method: 'POST' },
    { name: 'datacube.getusersummary', method: 'POST' },
    { name: 'draft.add', method: 'POST' },
    { name: 'draft.batchget', method: 'POST' },
    { name: 'draft.update', method: 'POST' },
    { name: 'freepublish.get', method: 'POST' },
    { name: 'freepublish.submit', method: 'POST' },
    { name: 'material.add_material', method: 'POST' },
    { name: 'material.del_material', method: 'POST' },
    { name: 'material.get_material', method: 'POST' },
    { name: 'menu.create', method: 'POST' },
    { name: 'menu.delete', method: 'GET' },
    { name: 'menu.get', method: 'GET' },
    { name: 'qrcode.create', method: 'POST' },
    { name: 'showqrcode', method: 'GET' },
    { name: 'tag.create', method: 'POST' },
    { name: 'tag.delete', method: 'POST' },
    { name: 'tag.list', method: 'GET' },
    { name: 'tag.members.blacklist', method: 'POST' },
    { name: 'tag.members.getblacklist', method: 'POST' },
    { name: 'tag.members.tag', method: 'POST' },
    { name: 'tag.members.unblacklist', method: 'POST' },
    { name: 'tag.members.untag', method: 'POST' },
    { name: 'tag.update', method: 'POST' },
    { name: 'user.get', method: 'GET' },
    { name: 'user.info.batchget', method: 'POST' },
    { name: 'user.info.updateremark', method: 'POST' },
])

/** 动作总数：由快照长度推导，避免两处维护 */
export const ACTION_COUNT = ACTION_MANIFEST.length
