# health 云函数

独立健康检查函数：`GET /health`，不经过鉴权、配置就绪判定或任何业务守卫，用于存活探测与契约版本自省。

## 形态

| 入口 | 用途 |
|------|------|
| `index.ts` | 事件入口（`tcb fn invoke`），返回六字段包络 |
| `function.config.ts` | 部署参数与环境变量唯一来源；其中 `triggers` 声明 http 触发，构建期自动生成 `server.js` 与 `scf_bootstrap` |

两种入口共用同一个 `main`，行为一致。本函数不访问数据库、不读业务配置，冷启动快，
适合作为外部监控的 HTTP 探针。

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
    "actionCount": 57,
    "isConfigReady": true
  },
  "error": null,
  "meta": { "attempts": 0, "durationMs": 1 }
}
```

- 路径不存在 → `404` `NOT_FOUND`；方法非 GET → `405` `METHOD_NOT_ALLOWED`，两者同样是六字段包络。
- 配置缺失时仍返回 `200`，通过 `isConfigReady=false` 表达，不抛错、不暴露缺失项名称以外的信息。

## 约束

- 只回显上述五项数据与请求标识，**不读取也不回显**密钥、环境 ID、数据库信息与请求体。
- **不引用任何其它云函数模块**：契约版本取自 `packages/runtime/src/shared/contract.ts`，配置判定由本目录 `lib/config.ts`
  调用通用 `packages/runtime/src/shared/env-probe.ts` 完成（必填项仅主密钥形状；轮换密钥填写时一并校验，签名窗口可选、非法值按默认处理且不计入缺失），
  动作数量取自构建期生成的 `packages/wechat-auth/src/action-manifest.ts` 快照。因此 `isConfigReady` 表达的是
  「平台配置是否就绪」，不等同于业务参数的完整校验。
- 配置读取收口在本目录 `lib/config.ts`，入口与其它模块不直接读 `process.env`。
- 请求日志使用 `packages/runtime/src/shared/request-log.ts` 的结构化单行输出，不落库。
- 完整动作清单（含方法）可读 `packages/wechat-auth/src/action-manifest.ts`，或调用 `/v1/actions` 自省端点。
