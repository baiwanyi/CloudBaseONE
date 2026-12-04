# health 云函数

独立健康检查函数：`GET /health`，不经过鉴权、配置就绪判定或任何业务守卫，用于存活探测与契约版本自省。

## 形态

| 入口 | 用途 |
|------|------|
| `index.ts` | 事件入口（`tcb fn invoke`），用 `defineFunction` 声明路由与中间件管道，返回六字段包络 |
| `function.config.ts` | 部署参数与环境变量唯一来源；其中 `triggers` 声明 http 触发，构建期自动生成 `server.js` 与 `scf_bootstrap` |

两种入口共用同一个 `main`，行为一致。本函数不访问数据库、不读业务配置，冷启动快，
适合作为外部监控的 HTTP 探针。

## 源码结构

| 文件 | 职责 |
|------|------|
| `index.ts` | 入口组装：作用域、计时中间件、错误归一、路由、404/405 与完成日志 |
| `lib/scope.ts` | 健康作用域：公共字段之上承载配置探针与管道写入的耗时 |
| `lib/middleware.ts` | `measureDuration` 中间件：管道与 handler 执行完毕后写入总耗时 |
| `lib/config.ts` | 配置探针：本函数唯一读取 `process.env` 的位置，按进程缓存 |
| `lib/response.ts` | 包络组装：成功、404/405 与异常失败统一为六字段 |

## 响应字段

```json
{
  "ok": true,
  "requestId": "…",
  "action": null,
  "data": {
    "serverTime": 1796053012424,
    "windowSeconds": 300,
    "apiVersion": "v1",
    "isConfigReady": true
  },
  "error": null,
  "meta": { "attempts": 0, "durationMs": 1 }
}
```

- 路径不存在 → `404` `NOT_FOUND`；方法非 GET → `405` `METHOD_NOT_ALLOWED`，两者同样是六字段包络。
- 配置缺失时仍返回 `200`，通过 `isConfigReady=false` 表达，不抛错、不暴露任何配置取值或缺失项名称。

## 约束

- 只回显上述四项数据与请求标识，**不读取也不回显**密钥、环境 ID、数据库信息与请求体。
- **不引用任何其它云函数模块**：契约版本取自 `packages/runtime/src/shared/contract.ts`，配置判定由 `lib/config.ts`
  调用通用 `packages/runtime/src/shared/env-probe.ts` 完成（必填项仅主密钥形状；轮换密钥填写时一并校验）。
  签名窗口固定取代码默认值，不读取环境变量，因此 `isConfigReady` 只表达「平台配置是否就绪」，不等同于业务参数的完整校验。
- 配置读取收口在 `lib/config.ts`，并在创建作用域时注入；入口与其它模块不直接读 `process.env`。
- 耗时由 `lib/middleware.ts` 的管道中间件统一写入作用域，响应 `meta.durationMs` 与请求日志共用同一数值，
  不在多处重复计时；管道在路由匹配前执行，未命中路由的 404/405 同样记录耗时。
- 请求日志使用 `packages/runtime/src/shared/request-log.ts` 的结构化单行输出，不落库。
