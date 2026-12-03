/**
 * 单元测试公共环境变量：为两个云函数提供测试专用的必填配置。
 * 复用约定：由 vitest 的 setupFiles 在每个测试文件执行前注入，测试文件仍可按需覆盖个别变量；
 * 密钥使用固定测试值，绝不复用任何真实环境的凭据。
 * 关键约束：只设置测试所需的最小集合，不引入数据库或上游连接配置；本文件不得被业务代码引用。
 */

process.env['CLOUDBASE_ENV_ID'] ??= 'test-env'
process.env['CLOUDBASE_MASTER_KEY'] ??= Buffer.alloc(32, 7).toString('base64')
process.env['CLOUDBASE_INTERNAL_SECRET'] ??= 'test-internal-secret-32-bytes-minimum'
process.env['CLOUDBASE_TICKET_TTL_MS'] ??= '30000'
process.env['WECHAT_GATEWAY_ORIGIN'] ??= 'https://test-env.service.tcloudbase.com'
