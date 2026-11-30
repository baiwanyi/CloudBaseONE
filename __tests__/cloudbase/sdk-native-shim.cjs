/**
 * 集成测试专用 SDK 加载器：用 Node 原生 require 加载 @cloudbase/js-sdk，
 * 绕开 Vitest/Vite 的模块转换。SDK 的 node CJS 入口会 patch fs 并定义
 * Symbol(graceful-fs.queue)；在 Vite 包装后的 fs 上该操作会失败。
 * 仅用于 vitest.integration.config.mts 的 alias，不参与任何部署产物。
 */
const path = require('node:path')
const { createRequire } = require('node:module')

const nodeRequire = createRequire(path.resolve(__dirname, '../../cloudbase/package.json'))
module.exports = nodeRequire('@cloudbase/js-sdk')
