/**
 * 统一函数的部署配置：唯一来源，构建脚本据此生成 cloudbaserc 并注入环境变量。
 * 该函数为事件形态（不声明 http 触发），对外路由由网关声明式创建，因此不产出 server 入口。
 * 关键约束：name 必须与目录名一致；envKeys 为该函数实际读取的全部环境变量。
 */
import { defineFunctionConfig } from '../../packages/cli/src/config'

export default defineFunctionConfig({
    name: 'cloudbase',
    timeout: 60,
    memorySize: 1024,
    runtime: 'Nodejs24.11',
    triggers: [{ type: 'event' }],
    envKeys: [
        'CLOUDBASE_REGION',
        'CLOUDBASE_ENV_ID',
        'CLOUDBASE_APIKEY',
        'CLOUDBASE_MASTER_KEY',
        'CLOUDBASE_MASTER_KEY_NEXT',
    ],
    sync: 'optional',
})
