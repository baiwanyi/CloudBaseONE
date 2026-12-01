/**
 * 平台文案层：错误码默认提示与各模块用户文案的唯一来源。
 * 复用约定：所有面向用户的中文提示、告警与审计文本集中于此，业务模块只引用常量或模板函数，
 * 不再内联中文字符串；带插值的文案以函数形式提供，调用方传入原始业务参数即可拼装；微信错误码
 * 的官方中文描述从 wechatErrorCodes.ts 读取，不在本文件维护第二份对照表。
 * 关键约束：上游英文 errmsg 一律不透出，兜底文案须带数字错误码；错误码表的键与 types.ts 的
 * ErrorCode 一一对应，新增错误码必须同步登记默认文案，避免空提示泄漏到响应包络。
 */
import type { ErrorCode, QuotaTier } from '../types'

/** 错误码 → 默认中文文案：调用方可覆盖，但不得为空 */
export const ERROR_MESSAGES: Readonly<Record<ErrorCode, string>> = {
    BAD_REQUEST: '请求格式不合法，请检查后重试',
    IDEMPOTENCY_KEY_REQUIRED: '该操作必须携带幂等键，请升级客户端后重试',
    AUTH_INVALID: '登录状态无效或已过期，请重新建立会话',
    AUTH_REVOKED: '会话已被吊销，请重新配对设备',
    AUTH_FORBIDDEN: '当前设备没有执行该操作的权限',
    IP_BLOCKED: '来源地址已被暂时封禁，请稍后再试',
    ACTION_UNKNOWN: '该操作不在平台已登记的接口清单内',
    NOT_FOUND: '请求的路径不存在',
    METHOD_NOT_ALLOWED: '请求方法不被允许',
    IDEMPOTENT_INFLIGHT: '相同操作正在执行中，请稍后重试',
    PAYLOAD_TOO_LARGE: '请求体或文件超过体积上限，请压缩后重试',
    RATE_LIMITED: '调用过于频繁，请稍后重试',
    INTERNAL_ERROR: '平台内部异常，请稍后重试',
    CREDENTIAL_INVALID: '云端凭据无法解密，请检查主密钥配置',
    CONFIG_MISSING: '平台配置缺失，请联系运维检查环境变量',
    UPSTREAM_UNAVAILABLE: '微信接口暂时不可用，请稍后重试',
    CIRCUIT_OPEN: '该账号的调用已被熔断，请稍后重试',
    TOKEN_REFRESH_BUSY: '等待其它实例完成 Token 刷新超时，请稍后重试',
}

/** 平台文案集合：按模块分组，静态项直接引用，插值项以函数拼装 */
export const MSG = {
    /** 账号同步 */
    accounts: {
        badAlias: '账号别名不合法：须为公众号 AppID 形态的字母数字串',
        badDisplayName: '账号显示名称不合法：不能为空且不超过 100 字',
        badField: '账号资料字段不合法：类型、默认作者、备注或账号状态超长或类型错误',
        notRegistered: (alias: string): string => `账号尚未在平台登记密钥：${alias}，请运维先完成账号登记`,
        disabled: (alias: string): string => `账号已被平台停用：${alias}，请联系运维处理`,
        synced: '账号资料已同步',
    },
    /** 通用提示 */
    common: {
        configMissing: '平台配置缺失或非法，请联系运维检查环境变量',
        configFormat: '主密钥格式非法，请检查环境变量',
        storeUnavailable: '数据存储暂时不可用，请稍后重试',
        storeWritePaused: '数据存储暂时不可用，写操作已暂停，请稍后重试',
        internal: '平台内部异常，请稍后重试',
        pathNotFound: '请求的路径不存在',
        actionUnknown: '该操作不在平台已登记的接口清单内',
        methodPost: '该路径只接受 POST',
        methodGet: '该路径只接受 GET',
        methodDelete: '该路径只接受 DELETE',
        methodGetOrPost: '该路径只接受 GET 或 POST',
        invokePost: '业务入口只接受 POST',
        ipInvalid: 'IP 格式不合法',
        ipBadFormat: 'IP 格式',
        ipMissing: '缺少 IP',
        removed: '已移除',
        notFound: '记录不存在',
        missingAuthorization: '缺少 Authorization 请求头，请重新建立会话',
        badAuthorization: 'Authorization 格式不合法，应为 Bearer <token>',
        accountPattern: 'account 须为 2~64 位的公众号 AppID（账号别名即 AppID）',
        missingAction: '缺少 action',
        queryNotObject: 'query 必须是对象',
        tokenInQueryRejected: '不接受客户端传入 access_token，令牌由平台统一注入',
        bodyNotObject: 'body 必须是 JSON 对象',
        fileNotObject: 'file 必须是对象',
        fileFields: 'file 需要 name、mime、dataBase64 三个字符串字段',
        ownerOnly: '只有 owner 设备可以管理访问控制名单',
        pairingFields: '需要 pairingCode 与 deviceName 两个字符串字段',
        missingRefreshToken: '缺少 refreshToken',
        missingClientId: '缺少 clientId',
        clientNotInGroup: '只能吊销同一设备组内的客户端',
        ipAndLevel: '需要 ip 字符串与 level（allow / block）',
        accountNotRegistered: (account: string): string => `账号 ${account} 未登记或已停用`,
        accountDisabled: (account: string): string => `账号 ${account} 已停用`,
        circuitTemporary: '该账号的调用已被临时熔断，请稍后重试',
        rateLimitedSoft: '请求过于频繁，请稍后再试',
        rateLimitedFast: '调用过于频繁，请稍后再试',
        inviteHint: '相同操作正在执行中，请稍后重试',
    },

    /** 鉴权 */
    auth: {
        badSignatureHeader: '签名头缺失或格式不合法，请检查客户端签名实现',
        timestampOutOfWindow: '请求时间戳超出允许窗口，请检查本机时间是否准确',
        credentialInvalid: '设备凭据无效，请重新配对',
        credentialUndecryptable: '设备凭据无法解密，请检查主密钥配置或重新配对',
        signatureMismatch: '请求签名校验未通过，请检查设备凭据与本机时间',
        nonceReplay: '重复的请求标识，疑似重放',
        deviceDisabled: '该设备已被停用，请重新配对',
        signatureLocked: '签名连续失败次数过多，请稍后重试',
        sessionTokenMissing: '缺少会话令牌，请重新建立会话',
        sessionInvalid: '会话无效或已过期，请重新建立会话',
        sessionIncomplete: '会话记录不完整，请重新建立会话',
        sessionRevoked: '会话已失效，请重新建立会话',
        sessionExpired: '会话已过期，请重新建立会话',
        deviceMissing: '设备记录不存在，请重新配对',
        actionForbidden: (action: string): string => `当前设备未被授权调用 ${action}`,
        accountForbidden: (account: string): string => `当前设备未被授权操作账号 ${account}`,
    },

    /** 会话与配对 */
    session: {
        pairingLength: '配对码应为 8 位',
        deviceNameInvalid: '设备名不能为空且不超过 40 个字符',
        pairingInvalid: '配对码无效或已过期，请重新生成',
        pairingExpired: '配对码已过期，请重新生成',
        pairingUsed: '配对码已被使用，请重新生成',
        refreshInvalid: '刷新令牌无效，请重新建立会话',
        refreshIncomplete: '刷新令牌记录不完整，请重新建立会话',
        refreshReused: '刷新令牌已被重复使用，该设备全部会话已吊销，请重新配对',
        refreshExpired: '刷新令牌已过期，请重新配对',
        refreshConcurrent: '刷新令牌并发使用，该设备全部会话已吊销，请重新配对',
        touchClient: '客户端活跃时间更新',
        touchSession: '会话活跃时间更新',
    },

    /** 准入与幂等 */
    guard: {
        rateLimited: '调用过于频繁，请稍后再试',
        noQuota: (tier: QuotaTier): string => `当前设备没有 ${tier} 档位的调用额度`,
        quotaUsedUp: (tier: QuotaTier): string => `今日 ${tier} 额度已用完，请次日再试`,
        quotaOccupied: (tier: QuotaTier): string => `今日 ${tier} 额度已被该操作占用，请勿重复提交`,
        scarceNeedsKey: '稀缺额度档位必须先取得幂等键',
        keyRequired: '该操作必须携带幂等键（X-Wx-Idempotency-Key），请升级客户端后重试',
        keyFormat: '幂等键须为 8~128 个可打印 ASCII 字符',
        quotaRollback: '配额回滚',
        idempotencyWriteback: '幂等记录写回',
        stuck: (clientId: string, action: string, recordId: string): string =>
            `幂等占位超时（IDEMPOTENCY_STUCK）：${clientId} ${action} 记录 ${recordId} 需人工核对`,
    },

    /** IP 防护 */
    ipGuard: {
        scan: '未携带凭据访问任意路径的次数异常，判定为扫描',
        shortBurst: '单位时间内未携带凭据的请求过多',
        longBurst: '十分钟内未携带凭据的请求持续超限',
        pairingAbuse: '配对码连续错误次数超限',
        signatureAbuse: '未认证请求连续失败次数超限',
        rateLimited: '请求过于频繁，请稍后再试',
    },

    /** 转发与上传 */
    forward: {
        mimeRejected: '仅支持 jpg、png、gif 三种图片格式',
        fileEmpty: '文件内容为空',
        fileTooLarge: (kb: number): string => `文件超过 ${kb} KB 上限，请压缩后重试`,
        magicMismatch: '文件头不是受支持的图片格式，请改用 jpg、png 或 gif',
        mimeMismatch: '文件声明的类型与实际内容不一致，请重新选择文件',
        fileRequired: '该动作需要上传文件',
        upstreamUnavailable: '微信接口暂时不可用，请稍后重试',
    },

    /** 配置解析 */
    config: {
        missing: (name: string): string => `缺少必填环境变量 ${name}`,
        invalid: (name: string, reason: string): string => `环境变量 ${name} 取值非法：${reason}`,
        positiveInt: '须为正整数',
        boolean: '须为 true 或 false',
        corsWildcard: '禁止通配符 *，只允许列出精确来源',
        corsOrigin: '来源须为 http/https 绝对地址且不含路径',
        tokenMode: '只允许 standard 或 stable',
        originHttps: '必须以 https:// 开头',
    },

    /** 令牌 */
    token: {
        recordCreateFailed: 'Token 记录创建失败，请稍后重试',
        refreshBusy: '等待其它实例完成 Token 刷新超时，请稍后重试',
        releaseLock: '刷新权释放',
        secretUndecryptable: '公众号密钥无法解密，请检查主密钥配置',
        fetchFailed: '无法连接微信接口换取访问令牌，请稍后重试',
        ipNotWhitelisted: '云端出口 IP 不在公众号白名单内，请把固定 EIP 加入后台白名单',
        credentialInvalid: '公众号凭据无效，请核对 AppID 与 AppSecret',
        noUsableToken: '微信未返回可用的访问令牌，请稍后重试',
        invalidateWriteback: '令牌失效回写',
    },

    /** 密码学 */
    crypto: {
        keyLength: (expected: number, actual: number): string =>
            `主密钥长度应为 ${expected} 字节，实际 ${actual} 字节`,
        cipherFormat: '密文格式不合法，期望 v1:iv:tag:data',
        cipherUndecryptable: '密文无法解密，请确认主密钥是否已轮换',
    },

    /** 存储 */
    store: {
        readFailed: (collection: string): string => `读取 ${collection} 失败`,
        queryFailed: (collection: string): string => `查询 ${collection} 失败`,
        writeFailed: (collection: string): string => `写入 ${collection} 失败`,
        insertFailed: (collection: string): string => `插入 ${collection} 失败`,
        updateFailed: (collection: string): string => `更新 ${collection} 失败`,
        updateWhereFailed: (collection: string): string => `条件更新 ${collection} 失败`,
        removeFailed: (collection: string): string => `删除 ${collection} 失败`,
    },

    /** 日志 */
    logger: {
        writeback: (requestId: string): string => `日志落库 ${requestId}`,
    },

    /** 告警 */
    alert: {
        wildcard: (clientId: string): string =>
            `客户端 ${clientId} 的 actions 含裸通配符，按未授权处理`,
        unknownAction: (action: string): string => `客户端调用了未登记的动作 ${action}`,
        degraded: '数据库回源失败，已启用只读缓存兜底',
    },

    /** 审计 */
    audit: {
        addIps: (level: string): string => `security.ips.add:${level}`,
        removeIps: 'security.ips.remove',
    },

    /** 未登记错误码兜底文案 */
    fallbackWechatHint: (errcode: number): string =>
        `微信接口返回错误（错误码 ${errcode}），请稍后重试`,
} as const
