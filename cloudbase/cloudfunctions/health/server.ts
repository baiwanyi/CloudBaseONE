/**
 * SCF Web 函数入口：把 Node HTTP 请求交给共享适配层，复用 index.ts 的同一个 main。
 * 复用约定：业务编排仍由 index.ts 承担，本文件只负责选择「HTTP 直连」这一种运行形态。
 * 关键约束：事件调用（tcb fn invoke）仍走 index.js，两条入口共享同一份业务逻辑；
 * 本文件不得导入任何业务模块或读取配置，否则 Web 入口会绕过统一守卫。
 */
import { main } from './index'
import { startHttpServer } from '../../middleware/http/server'

startHttpServer(main)
