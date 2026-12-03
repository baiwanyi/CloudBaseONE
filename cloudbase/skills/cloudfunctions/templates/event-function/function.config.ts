/**
 * 模板函数的部署配置：构建脚本据此生成 cloudbaserc、注入环境变量并决定是否产出 Web 入口。
 * 生成后脚手架会把 name 与 http 触发的 path 自动改写为实际函数名，并修正本文件的相对 import 深度。
 * 关键约束：name 必须与目录名一致；envKeys 为该函数实际读取的全部环境变量，不需要时写空数组；
 * 声明 `{ type: 'http', path: '/xxx' }` 即成为 Web 函数（构建期生成 server 入口与启动脚本）。
 */
import { defineFunctionConfig } from '../../../../packages/cli/src/config'

export default defineFunctionConfig({
    name: 'template',
    timeout: 60,
    memorySize: 1024,
    runtime: 'Nodejs24.11',
    triggers: [{ type: 'event' }],
    envKeys: [],
    sync: 'optional',
})
