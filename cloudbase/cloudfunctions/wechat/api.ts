/**
 * API 接口契约层：声明公众号云函数对外端点的方法、鉴权、入参与响应的运行时可读元数据。
 * 复用约定：路径与前缀一律引用 endpoints.ts；运行期只消费 path / match / methods 三项（供入口方法
 * 白名单校验），auth / request / response / description 是人工维护的接口说明，运行时不读取。
 * 关键约束：契约表是只读元数据，新增端点须同步登记；改 path / methods 等同破坏性升级；设备鉴权端点
 * 由统一 `cloudbase` 云函数承载，本表不得再登记配对、会话或设备管理路径。
 */
import { ENDPOINTS } from './lib/endpoints'

/** HTTP 方法：与入口 assertMethodAllowed 的口径一致 */
export type ApiMethod = 'GET' | 'POST' | 'DELETE'

/** 鉴权模式：公众号业务端点只使用 session 或 owner */
export type ApiAuthMode = 'session' | 'owner'

/** 参数所在位置 */
export type ApiParamLocation = 'path' | 'query' | 'body' | 'file' | 'header'

/** 单个入参声明：运行时不读取 */
export interface ApiParamSpec {
    readonly name: string
    readonly location: ApiParamLocation
    readonly required: boolean
    readonly description: string
}

/** 单个端点契约：path / match / methods 参与运行期校验，其余字段仅为接口说明 */
export interface ApiEndpointContract {
    readonly name: string
    readonly path: string
    readonly match: 'exact' | 'prefix'
    readonly methods: readonly ApiMethod[]
    readonly auth: ApiAuthMode
    readonly request: readonly ApiParamSpec[]
    readonly response: readonly string[]
    readonly description: string
}

/** 全部对外端点契约：顺序为精确端点在前、前缀端点紧随其后 */
export const API_CONTRACTS: readonly ApiEndpointContract[] = [
    {
        name: 'accountsSync',
        path: ENDPOINTS.accountsSync,
        match: 'exact',
        methods: ['POST'],
        auth: 'session',
        request: [
            { name: 'alias', location: 'body', required: true, description: '平台账号别名，与公众号 AppID 同值' },
            { name: 'displayName', location: 'body', required: true, description: '显示名称' },
            { name: 'accountType', location: 'body', required: false, description: '账号类型' },
            { name: 'verified', location: 'body', required: false, description: '认证状态' },
            { name: 'defaultAuthor', location: 'body', required: false, description: '默认作者' },
            { name: 'remark', location: 'body', required: false, description: '备注' },
            { name: 'status', location: 'body', required: false, description: '账号状态' },
        ],
        response: ['alias', 'actionScope', 'accountStatus', 'syncedAt'],
        description: '上报账号业务资料并回写可用动作范围，不接收也不返回任何密钥字段',
    },
    {
        name: 'actions',
        path: ENDPOINTS.actions,
        match: 'exact',
        methods: ['GET'],
        auth: 'session',
        request: [],
        response: ['actions'],
        description: '返回已登记动作的自省清单，供客户端能力探测',
    },
    {
        name: 'ips',
        path: ENDPOINTS.ips,
        match: 'exact',
        methods: ['GET', 'POST'],
        auth: 'owner',
        request: [
            { name: 'level', location: 'query', required: false, description: 'GET 过滤档位：allow / block' },
            { name: 'limit', location: 'query', required: false, description: 'GET 每页条数' },
            { name: 'cursor', location: 'query', required: false, description: 'GET lastSeenAt 游标' },
            { name: 'ip', location: 'body', required: true, description: 'POST 明文 IP' },
            { name: 'reason', location: 'body', required: false, description: 'POST 备注' },
            { name: 'durationSeconds', location: 'body', required: false, description: 'POST 封禁时长' },
        ],
        response: ['entries', 'cursor', 'applied'],
        description: 'owner 读取或变更 IP 白名单与黑名单',
    },
    {
        name: 'ip',
        path: ENDPOINTS.ipsPrefix,
        match: 'prefix',
        methods: ['DELETE'],
        auth: 'owner',
        request: [{ name: 'ip', location: 'path', required: true, description: '待移除的明文 IP' }],
        response: ['removed'],
        description: 'owner 移除指定 IP 名单记录',
    },
    {
        name: 'invoke',
        path: ENDPOINTS.invoke,
        match: 'exact',
        methods: ['POST'],
        auth: 'session',
        request: [
            { name: 'account', location: 'body', required: true, description: '公众号 AppID（账号别名即 AppID）' },
            { name: 'action', location: 'body', required: true, description: '已登记动作名' },
            { name: 'query', location: 'body', required: false, description: 'query 白名单键值' },
            { name: 'body', location: 'body', required: false, description: '上游 JSON 请求体' },
            { name: 'file', location: 'file', required: false, description: '上传载荷' },
            { name: 'x-wx-idempotency-key', location: 'header', required: false, description: '写动作幂等键' },
        ],
        response: ['ok', 'requestId', 'action', 'data', 'error', 'meta'],
        description: '业务单入口：鉴权、幂等、限流、熔断、配额、占位后转发上游',
    },
] as const

/** 按路径匹配契约：先精确匹配，再按前缀匹配 */
export function matchContract(path: string): ApiEndpointContract | null {
    for (const contract of API_CONTRACTS) {
        if (contract.match === 'exact' && contract.path === path) {
            return contract
        }
    }
    for (const contract of API_CONTRACTS) {
        if (contract.match === 'prefix' && path.startsWith(contract.path)) {
            return contract
        }
    }
    return null
}

/** 取路径允许的方法白名单：未知路径返回空数组，由入口决定错误语义 */
export function allowedMethodsFor(path: string): readonly ApiMethod[] {
    return matchContract(path)?.methods ?? []
}
