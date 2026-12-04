/**
 * 公众号中转函数的部署配置：Web 形态，挂载 /wechat，由部署命令创建并透传子路径。
 * 复用约定：name 必须与目录名一致；envKeys 为必填项，optionalEnvKeys 缺失时由 lib/config 走缺省分支。
 * 关键约束：主密钥与管理密钥缺失即中止构建；管理密钥缺失会使管理面完全不可用。
 */
import { defineFunctionConfig } from '../../packages/cli/src/config'

export default defineFunctionConfig({
    name: 'wechat',
    timeout: 60,
    memorySize: 1024,
    runtime: 'Nodejs24.11',
    triggers: [{ type: 'http', path: '/wechat' }],
    envKeys: [
        'CLOUDBASE_REGION',
        'CLOUDBASE_ENV_ID',
        'CLOUDBASE_APIKEY',
        'WECHAT_MASTER_KEY',
        'WECHAT_ADMIN_KEY',
    ],
    optionalEnvKeys: [
        'WECHAT_MASTER_KEY_NEXT',
        'WECHAT_ADMIN_KEY_NEXT',
        'WECHAT_TOKEN_MODE',
        'WECHAT_REQUEST_TIMEOUT_MS',
        'WECHAT_API_BASE',
        'WECHAT_ALLOWED_CIDRS',
        'WECHAT_CALLBACK_ALLOWED_CIDRS',
    ],
    sync: 'optional',
})
