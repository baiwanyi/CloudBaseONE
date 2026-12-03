/**
 * 健康检查函数的部署配置：唯一来源，构建脚本据此生成 cloudbaserc、注入环境变量、
 * 并据 `triggers` 中的 http 触发生成 Web 入口与启动脚本。
 * 关键约束：name 必须与目录名一致；envKeys 为必填变量，optionalEnvKeys 为可缺省变量；
 * 健康检查不依赖任何密钥——配置缺失时仍返回 200，只把 isConfigReady 置 false。
 */
import { defineFunctionConfig } from '../../packages/cli/src/config'

export default defineFunctionConfig({
    name: 'health',
    timeout: 60,
    memorySize: 1024,
    runtime: 'Nodejs24.11',
    triggers: [{ type: 'http', path: '/health' }],
    envKeys: [],
    optionalEnvKeys: ['CLOUDBASE_MASTER_KEY', 'CLOUDBASE_MASTER_KEY_NEXT'],
    sync: 'required',
})
