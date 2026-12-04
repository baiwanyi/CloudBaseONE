/**
 * 设备鉴权域中文文案：配对、会话、签名与授权失败提示的唯一来源。
 * 复用约定：错误构造只读取本文件，调用方不再拼接业务文案；
 * 提示保持粗粒度，避免泄露设备是否存在、密钥是否匹配等探测信息。
 * 关键约束：不返回堆栈、令牌、密钥或数据库原始错误，所有失败都转成可展示的中文提示。
 */

/** 设备停用文案：签名与生命周期共用同一句，避免两处漂移 */
const DEVICE_DISABLED = '该设备已被停用，请重新配对'

/** 通用失败文案 */
export const AUTH_MESSAGES = {
    internal: '设备鉴权服务异常，请稍后重试',
    credentialUndecryptable: '设备凭据无效，请重新配对',
    degradedWriteBlocked: '设备档案读取降级，暂不可执行写操作，请稍后重试',
    cipherFormat: '凭据密文格式不合法',
    cipherUndecryptable: '凭据密文无法解密',
    keyLength: (expected: number, actual: number): string => `主密钥长度须为 ${expected} 字节，当前为 ${actual} 字节`,
} as const

/** 签名校验文案 */
export const SIGNATURE_MESSAGES = {
    badHeader: '签名头缺失或格式不合法，请检查客户端签名实现',
    timestampOutOfWindow: '请求时间戳超出允许窗口，请检查本机时间是否准确',
    credentialInvalid: '设备凭据无效，请重新配对',
    signatureMismatch: '请求签名校验未通过，请检查设备凭据与本机时间',
    nonceReplay: '重复的请求标识，疑似重放',
    deviceDisabled: DEVICE_DISABLED,
    signatureLocked: '签名连续失败次数过多，请稍后重试',
    illegalActions: '设备动作配置含非法通配项，请联系管理员重新配对',
} as const

/** 会话校验文案 */
export const SESSION_MESSAGES = {
    tokenMissing: '缺少会话令牌，请重新建立会话',
    invalid: '会话无效或已过期，请重新建立会话',
    incomplete: '会话记录不完整，请重新建立会话',
    revoked: '会话已失效，请重新建立会话',
    expired: '会话已过期，请重新建立会话',
    deviceMissing: '设备记录不存在，请重新配对',
    actionForbidden: (action: string): string => `当前设备未被授权调用 ${action}`,
    accountForbidden: (account: string | null): string => `当前设备未被授权操作账号 ${account ?? '（未指定）'}`,
} as const

/** 配对与生命周期文案 */
export const LIFECYCLE_MESSAGES = {
    pairingLength: '配对码应为 8 位',
    deviceNameInvalid: '设备名不能为空且不超过 40 个字符',
    pairingInvalid: '配对码无效，请重新获取',
    refreshInvalid: '刷新令牌无效，请重新建立会话',
    refreshIncomplete: '会话记录不完整，请重新建立会话',
    refreshReused: '刷新令牌疑似泄露，该设备全部会话已吊销',
    refreshConcurrent: '会话正在轮换，该设备全部会话已吊销',
    refreshRetry: '会话正在轮换，请稍后重试',
    deviceDisabled: DEVICE_DISABLED,
    refreshExpired: '刷新令牌已过期，请重新建立会话',
    refreshOwnerMismatch: '刷新令牌与设备标识不匹配',
    touchClient: '更新设备活跃时间失败',
    touchSession: '更新会话活跃时间失败',
    missingMasterKey: '主密钥配置为空',
    clientIdConflict: '设备标识生成冲突，请重试配对',
} as const
