/**
 * 公众号动作表：唯一接口契约来源，表内即白名单，只登记现用动作，供上传与治理两侧共用。
 * 复用约定：`write` / `idempotent` / `replayFields` 三项必填、不设默认值——把写动作误标成只读
 * 会让它按更宽松的配额与重试策略执行，属朝不安全一侧倾斜的默认值；上游路径是拼接的唯一来源。
 * 关键约束：不接受客户端传入 path 或 host（否则平台退化为任意地址代理）；预留动作一律不登记，
 * 启用时逐条登记并单独授权；动作表在运行期由 Object.freeze 兜底不可变，本模块不读环境配置。
 */

/** 单条转发规则：不可变，表内即白名单 */
export interface ActionRule {
    /** 上游相对路径，唯一来源 */
    readonly path: string
    readonly method: 'GET' | 'POST'
    /** token：注入 access_token；none：跳过（showqrcode） */
    readonly auth: 'token' | 'none'
    /** 决定是否允许自动重试 */
    readonly idempotent: boolean
    /** 允许从客户端透传的 query 键白名单 */
    readonly query: readonly string[]
    /** default（8s）或 upload（45s） */
    readonly timeout: 'default' | 'upload'
    /** 上游可能返回二进制（仅作提示；实际以响应 Content-Type 判定） */
    readonly binary: boolean
    /** multipart 上传 */
    readonly upload: boolean
    /** 参与写入配额与更严限流 */
    readonly write: boolean
    /** 非幂等动作回放时保留的业务标识字段；幂等动作为空数组 */
    readonly replayFields: readonly string[]
}

/** 动作自省条目 */
export interface ActionDescriptor {
    readonly name: string
    readonly path: string
    readonly method: 'GET' | 'POST'
    readonly params: readonly string[]
    readonly idempotent: boolean
    readonly write: boolean
    readonly upload: boolean
}

/** 必填三项：决定重试、配额与落库内容，必须在每一条目上显式声明 */
type RequiredRuleFields = Pick<ActionRule, 'idempotent' | 'write' | 'replayFields'>

/**
 * 构造一条规则。
 * 默认值只覆盖「绝大多数动作取值相同」的字段；required 放在展开顺序最后，避免被 defaults 覆盖。
 */
function rule(path: string, required: RequiredRuleFields, defaults: Partial<ActionRule> = {}): ActionRule {
    return Object.freeze({
        path,
        method: 'POST',
        auth: 'token',
        query: [],
        timeout: 'default',
        binary: false,
        upload: false,
        ...defaults,
        ...required,
    })
}

/** 基础网络通信（3）：全部只读，仅读取微信侧解析/ping 结果与官方 IP 列表，不产生后台变更。 */
const BASE_ACTIONS = {
    'base.callbackcheck': rule('/cgi-bin/callback/check', { idempotent: true, write: false, replayFields: [] }),
    'base.getapidomainip': rule(
        '/cgi-bin/get_api_domain_ip',
        { idempotent: true, write: false, replayFields: [] },
        { method: 'GET' },
    ),
    'base.getcallbackip': rule(
        '/cgi-bin/getcallbackip',
        { idempotent: true, write: false, replayFields: [] },
        { method: 'GET' },
    ),
}

/** 菜单（3）：create 为覆盖语义，天然幂等 */
const MENU_ACTIONS = {
    'menu.get': rule('/cgi-bin/menu/get', { idempotent: true, write: false, replayFields: [] }, { method: 'GET' }),
    'menu.create': rule('/cgi-bin/menu/create', { idempotent: true, write: true, replayFields: [] }),
    'menu.delete': rule('/cgi-bin/menu/delete', { idempotent: true, write: true, replayFields: [] }, { method: 'GET' }),
}

/** 粉丝与标签（12）：tag.create 重名会返回 45157，故非幂等 */
const USER_ACTIONS = {
    'user.get': rule(
        '/cgi-bin/user/get',
        { idempotent: true, write: false, replayFields: [] },
        { method: 'GET', query: ['next_openid'] },
    ),
    'user.info.batchget': rule('/cgi-bin/user/info/batchget', { idempotent: true, write: false, replayFields: [] }),
    'user.info.updateremark': rule('/cgi-bin/user/info/updateremark', { idempotent: true, write: true, replayFields: [] }),
}

/** 标签（9） */
const TAG_ACTIONS = {
    'tag.list': rule('/cgi-bin/tags/get', { idempotent: true, write: false, replayFields: [] }, { method: 'GET' }),
    'tag.create': rule('/cgi-bin/tags/create', { idempotent: false, write: true, replayFields: ['tag'] }),
    'tag.update': rule('/cgi-bin/tags/update', { idempotent: true, write: true, replayFields: [] }),
    'tag.delete': rule('/cgi-bin/tags/delete', { idempotent: true, write: true, replayFields: [] }),
    'tag.members.tag': rule('/cgi-bin/tags/members/batchtagging', { idempotent: true, write: true, replayFields: [] }),
    'tag.members.untag': rule('/cgi-bin/tags/members/batchuntagging', { idempotent: true, write: true, replayFields: [] }),
    'tag.members.blacklist': rule('/cgi-bin/tags/members/batchblacklist', { idempotent: true, write: true, replayFields: [] }),
    'tag.members.unblacklist': rule('/cgi-bin/tags/members/batchunblacklist', {
        idempotent: true,
        write: true,
        replayFields: [],
    }),
    'tag.members.getblacklist': rule('/cgi-bin/tags/members/getblacklist', {
        idempotent: true,
        write: false,
        replayFields: [],
    }),
}

/** 数据统计（21）：全部 POST + body，全部只读幂等 */
const DATACUBE_ACTIONS = {
    'datacube.getusersummary': rule('/datacube/getusersummary', { idempotent: true, write: false, replayFields: [] }),
    'datacube.getusercumulate': rule('/datacube/getusercumulate', { idempotent: true, write: false, replayFields: [] }),
    'datacube.getarticlesummary': rule('/datacube/getarticlesummary', {
        idempotent: true,
        write: false,
        replayFields: [],
    }),
    'datacube.getuserreadhour': rule('/datacube/getuserreadhour', { idempotent: true, write: false, replayFields: [] }),
    'datacube.getusersharehour': rule('/datacube/getusersharehour', { idempotent: true, write: false, replayFields: [] }),
    'datacube.getuserread': rule('/datacube/getuserread', { idempotent: true, write: false, replayFields: [] }),
    'datacube.getusershare': rule('/datacube/getusershare', { idempotent: true, write: false, replayFields: [] }),
    'datacube.getarticletotal': rule('/datacube/getarticletotal', { idempotent: true, write: false, replayFields: [] }),
    'datacube.getbizsummary': rule('/datacube/getbizsummary', { idempotent: true, write: false, replayFields: [] }),
    'datacube.getarticleread': rule('/datacube/getarticleread', { idempotent: true, write: false, replayFields: [] }),
    'datacube.getarticleshare': rule('/datacube/getarticleshare', { idempotent: true, write: false, replayFields: [] }),
    'datacube.getarticletotaldetail': rule('/datacube/getarticletotaldetail', {
        idempotent: true,
        write: false,
        replayFields: [],
    }),
    'datacube.getupstreammsg': rule('/datacube/getupstreammsg', { idempotent: true, write: false, replayFields: [] }),
    'datacube.getupstreammsghour': rule('/datacube/getupstreammsghour', {
        idempotent: true,
        write: false,
        replayFields: [],
    }),
    'datacube.getupstreammsgweek': rule('/datacube/getupstreammsgweek', {
        idempotent: true,
        write: false,
        replayFields: [],
    }),
    'datacube.getupstreammsgmonth': rule('/datacube/getupstreammsgmonth', {
        idempotent: true,
        write: false,
        replayFields: [],
    }),
    'datacube.getupstreammsgdist': rule('/datacube/getupstreammsgdist', {
        idempotent: true,
        write: false,
        replayFields: [],
    }),
    'datacube.getupstreammsgdistweek': rule('/datacube/getupstreammsgdistweek', {
        idempotent: true,
        write: false,
        replayFields: [],
    }),
    'datacube.getupstreammsgdistmonth': rule('/datacube/getupstreammsgdistmonth', {
        idempotent: true,
        write: false,
        replayFields: [],
    }),
    'datacube.getinterfacesummary': rule('/datacube/getinterfacesummary', {
        idempotent: true,
        write: false,
        replayFields: [],
    }),
    'datacube.getinterfacesummaryhour': rule('/datacube/getinterfacesummaryhour', {
        idempotent: true,
        write: false,
        replayFields: [],
    }),
}

/** 素材（3）：上传类走 multipart + 长超时 + 非幂等 */
const MATERIAL_ACTIONS = {
    'material.add_material': rule(
        '/cgi-bin/material/add_material',
        { idempotent: false, write: true, replayFields: ['media_id', 'url'] },
        { query: ['type'], timeout: 'upload', upload: true },
    ),
    'material.del_material': rule('/cgi-bin/material/del_material', { idempotent: true, write: true, replayFields: [] }),
    'material.get_material': rule(
        '/cgi-bin/material/get_material',
        { idempotent: true, write: false, replayFields: [] },
        { binary: true },
    ),
}

/** 草稿与发布（5）：draft.add 与 freepublish.submit 非幂等，重复即多条草稿 / 二次群发 */
const DRAFT_ACTIONS = {
    'draft.add': rule('/cgi-bin/draft/add', { idempotent: false, write: true, replayFields: ['media_id'] }),
    'draft.update': rule('/cgi-bin/draft/update', { idempotent: true, write: true, replayFields: [] }),
    'draft.batchget': rule('/cgi-bin/draft/batchget', { idempotent: true, write: false, replayFields: [] }),
    'freepublish.submit': rule('/cgi-bin/freepublish/submit', {
        idempotent: false,
        write: true,
        replayFields: ['publish_id'],
    }),
    'freepublish.get': rule('/cgi-bin/freepublish/get', { idempotent: true, write: false, replayFields: [] }),
}

/** 留言（8）：reply.add 每条留言仅一条回复，重复追加会产生重复实体 */
const COMMENT_ACTIONS = {
    'comment.list': rule('/cgi-bin/comment/list', { idempotent: true, write: false, replayFields: [] }),
    'comment.open': rule('/cgi-bin/comment/open', { idempotent: true, write: true, replayFields: [] }),
    'comment.close': rule('/cgi-bin/comment/close', { idempotent: true, write: true, replayFields: [] }),
    'comment.reply.add': rule('/cgi-bin/comment/reply/add', { idempotent: false, write: true, replayFields: [] }),
    'comment.reply.delete': rule('/cgi-bin/comment/reply/delete', { idempotent: true, write: true, replayFields: [] }),
    'comment.markelect': rule('/cgi-bin/comment/markelect', { idempotent: true, write: true, replayFields: [] }),
    'comment.unmarkelect': rule('/cgi-bin/comment/unmarkelect', { idempotent: true, write: true, replayFields: [] }),
    'comment.delete': rule('/cgi-bin/comment/delete', { idempotent: true, write: true, replayFields: [] }),
}

/** 二维码（2）：showqrcode 免 token，仅透传 ticket */
const QRCODE_ACTIONS = {
    'qrcode.create': rule('/cgi-bin/qrcode/create', {
        idempotent: false,
        write: true,
        replayFields: ['ticket', 'expire_seconds', 'url'],
    }),
    showqrcode: rule(
        '/cgi-bin/showqrcode',
        { idempotent: true, write: false, replayFields: [] },
        { method: 'GET', auth: 'none', query: ['ticket'], binary: true },
    ),
}

/** 动作表：键为动作名，值为不可变规则；新增接口只加一行 */
export const ACTIONS = {
    ...BASE_ACTIONS,
    ...MENU_ACTIONS,
    ...USER_ACTIONS,
    ...TAG_ACTIONS,
    ...DATACUBE_ACTIONS,
    ...MATERIAL_ACTIONS,
    ...DRAFT_ACTIONS,
    ...COMMENT_ACTIONS,
    ...QRCODE_ACTIONS,
} as const satisfies Record<string, ActionRule>

/** 动作名的字面量联合：授权配置、日志字段与客户端映射都以它为准 */
export type ActionName = keyof typeof ACTIONS

/** 是否已登记的动作（纯查表，不做模糊匹配） */
export function isKnownAction(name: string): name is ActionName {
    return Object.hasOwn(ACTIONS, name)
}

/**
 * 解析动作：未登记一律返回 null，由调用方转 404 ACTION_UNKNOWN。
 * 表内即白名单，MUST NOT 回退到路径透传。
 */
export function resolveAction(name: string): ActionRule | null {
    if (!isKnownAction(name)) {
        return null
    }
    return ACTIONS[name]
}

/** 返回全部动作的自省描述，供客户端做能力探测 */
export function listActions(): readonly ActionDescriptor[] {
    return Object.entries(ACTIONS).map(([name, action]) => {
        const params: string[] = [...action.query]
        if (action.upload) {
            params.push('file')
        } else if (action.method === 'POST') {
            params.push('body')
        }
        return {
            name,
            path: action.path,
            method: action.method,
            params,
            idempotent: action.idempotent,
            write: action.write,
            upload: action.upload,
        }
    })
}

/** 动作总数：健康检查用，避免把整张表塞进响应 */
export function countActions(): number {
    return Object.keys(ACTIONS).length
}
