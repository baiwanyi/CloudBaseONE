/**
 * API 接口契约层：声明平台对外端点的方法、鉴权、入参与响应的运行时可读元数据。
 * 复用约定：路径与前缀一律引用 endpoints.ts；运行期只消费 path / match / methods 三项（供入口方法
 * 白名单校验），auth / request / response / description 是人工维护的接口说明，运行时不读取。
 * 关键约束：契约表是只读元数据，新增端点须同步登记；改 path / methods 等同破坏性升级，改说明字段
 * 不影响行为但须随实现同步，否则会与实现漂移；前缀端点按 startsWith 匹配，未知路径返回空方法集
 * 由入口转 404，不得放宽为默认放行。
 */
import { ENDPOINTS } from './lib/endpoints'

/** HTTP 方法：与入口 assertMethodAllowed 的口径一致 */
export type ApiMethod = 'GET' | 'POST' | 'DELETE'

/** 鉴权模式：none 为配对入口，signature 为 A 类签名，session 为 B 类会话，owner 追加角色校验 */
export type ApiAuthMode = 'none' | 'signature' | 'session' | 'owner'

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
        name: 'pair',
        path: ENDPOINTS.pair,
        match: 'exact',
        methods: ['POST'],
        auth: 'none',
        request: [
            { name: 'pairingCode', location: 'body', required: true, description: '一次性配对码' },
            { name: 'deviceName', location: 'body', required: true, description: '设备显示名' },
        ],
        response: ['clientId', 'clientSecret', 'accountHints'],
        description: '用配对码换取设备凭据，配对码一次性使用',
    },
    {
        name: 'session',
        path: ENDPOINTS.session,
        match: 'exact',
        methods: ['POST'],
        auth: 'signature',
        request: [
            { name: 'x-wx-client-id', location: 'header', required: true, description: '设备标识' },
            { name: 'x-wx-timestamp', location: 'header', required: true, description: '秒级时间戳' },
            { name: 'x-wx-nonce', location: 'header', required: true, description: '一次性随机串' },
            { name: 'x-wx-signature', location: 'header', required: true, description: '请求签名' },
        ],
        response: ['sessionToken', 'sessionExpiresIn', 'refreshToken', 'refreshExpiresIn'],
        description: '签名验签通过后签发会话与刷新令牌',
    },
    {
        name: 'refresh',
        path: ENDPOINTS.refresh,
        match: 'exact',
        methods: ['POST'],
        auth: 'signature',
        request: [
            { name: 'refreshToken', location: 'body', required: true, description: '刷新令牌，轮换后立即作废' },
        ],
        response: ['sessionToken', 'sessionExpiresIn', 'refreshToken', 'refreshExpiresIn'],
        description: '轮换刷新令牌并签发新会话，重用旧值将吊销该设备全部会话',
    },
    {
        name: 'logout',
        path: ENDPOINTS.logout,
        match: 'exact',
        methods: ['POST'],
        auth: 'session',
        request: [{ name: 'authorization', location: 'header', required: true, description: 'Bearer 会话令牌' }],
        response: ['revoked'],
        description: '吊销当前会话，不影响其它窗口与设备',
    },
    {
        name: 'devices',
        path: ENDPOINTS.devices,
        match: 'exact',
        methods: ['GET'],
        auth: 'session',
        request: [
            { name: 'limit', location: 'query', required: false, description: '每页条数' },
            { name: 'cursor', location: 'query', required: false, description: 'lastSeenAt 游标' },
        ],
        response: ['devices', 'cursor'],
        description: '列出本设备组内的客户端及在线会话数',
    },
    {
        name: 'device',
        path: ENDPOINTS.devicesPrefix,
        match: 'prefix',
        methods: ['DELETE'],
        auth: 'session',
        request: [{ name: 'clientId', location: 'path', required: true, description: '待吊销的客户端标识' }],
        response: ['revokedClientId'],
        description: '吊销同组内指定客户端并停用其全部会话',
    },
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
