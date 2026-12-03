/**
 * 统一函数的部署配置：唯一来源，构建脚本据此生成 cloudbaserc 并注入环境变量。
 * 该函数为 Web 形态，声明 /cloudbase 网关路由，由部署命令自动创建并透传子路径。
 * 关键约束：name 必须与目录名一致；envKeys 为该函数实际读取的全部环境变量。
 */
import { defineFunctionConfig } from '../../packages/cli/src/config'

export default defineFunctionConfig({
    name: 'cloudbase',
    timeout: 60,
    memorySize: 1024,
    runtime: 'Nodejs24.11',
    triggers: [{ type: 'http', path: '/cloudbase' }],
    envKeys: [
        'CLOUDBASE_REGION',
        'CLOUDBASE_ENV_ID',
        'CLOUDBASE_APIKEY',
        'CLOUDBASE_MASTER_KEY',
        'CLOUDBASE_MASTER_KEY_NEXT',
        'CLOUDBASE_CLIENT_IP_FIELD',
        'CLOUDBASE_SECRET_ID',
        'CLOUDBASE_SECRET_KEY',
        'CLOUDBASE_SECRET_TOKEN',
        'CLOUDBASE_INTERNAL_SECRET',
        'CLOUDBASE_TICKET_TTL_MS',
        'WECHAT_GATEWAY_ORIGIN',
    ],
    sync: 'optional',
})
