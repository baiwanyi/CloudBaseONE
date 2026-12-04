/**
 * 设备鉴权端点文案：只描述输入约束与来源，不包含业务术语。
 * 复用约定：错误码与文案经 shared/envelope 返回，域内错误文案取自 device/messages。
 * 关键约束：不返回堆栈、令牌、密钥、环境 ID 与客户端 IP 明文。
 */
export const ENDPOINT_MESSAGES = {
    pairingFields: '配对码与设备名必须是字符串',
    missingRefreshToken: '缺少 refreshToken',
    missingClientId: '缺少目标设备 ID',
    clientNotInGroup: '目标设备不在当前设备组',
    methodPost: '该端点只接受 POST',
    methodGet: '该端点只接受 GET',
    methodDelete: '该端点只接受 DELETE',
    notFound: '路径不存在',
    missingBearer: '缺少或错误的会话凭据',
    accessDenied: '来源地址不在允许范围内',
    internal: '设备鉴权服务异常',
} as const
