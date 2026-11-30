/**
 * SCF Web 函数入口：把 Node HTTP 请求交给共享适配层，复用 index.ts 的同一个 main。
 * 复用约定：业务编排、鉴权与会话仍由 index.ts 承担，本文件只负责选择「HTTP 直连」形态；
 * 事件调用（tcb fn invoke）与 HTTP 请求共用同一份守卫与错误映射，行为一致。
 * 关键约束：不得在此导入任何业务模块或读取配置，否则会绕过统一入口的编排时序；
 * 数据库凭据走 API Key（config.apiKey），与函数形态无关，切换形态不影响数据库访问。
 */
import { main } from './index'
import { startHttpServer } from '../../middleware/http/server'

startHttpServer(main)
