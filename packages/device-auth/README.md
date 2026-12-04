# 设备鉴权域（device-auth）

本包承载设备鉴权域的服务端能力：配对码与设备档案、会话签发与轮换、签名/会话请求校验、动作与账号授权、失败锁定、凭据加解密。包内不读取环境变量、不引用任何云函数模块，所有配置、存储与缓存能力由调用方注入。

## 1. 定位与接入

| 包 | 业务语义 | 典型内容 |
|---|---|---|
| `packages/runtime` | 无 | HTTP 事件归一、响应出口、守卫链、安全原语、缓存、包络、错误归一、日志、通用环境探针 |
| `packages/device-auth` | 有 | 配对、会话、验签、授权、失败锁定、凭据密文、`cloudbase.*` 默认动作 |

**主入口**统一导出生命周期、校验、授权、锁定、加解密、错误工厂与常量：

```ts
import {
    createDeviceAuthLifecycle,
    createDeviceAuthVerification,
    createFailureLockout,
    assertNotDegraded,
    isActionAllowed,
    hasIllegalWildcard,
    isAccountAllowed,
    buildSignatureCanonical,
    parseMasterKey,
    encryptSecret,
    decryptSecret,
    DeviceAuthError,
    badRequest,
    authInvalid,
    authForbidden,
    rateLimited,
    internalError,
    DEFAULT_DAILY_QUOTA,
    DEFAULT_DEVICE_ACTIONS,
} from '../../packages/device-auth/src'
```

**子路径导出**（不在主入口）：

| 路径 | 导出内容 |
|---|---|
| `src/constants` | `SELF_SERVICE_ACTIONS`、有效期/阈值常量、状态码表 |
| `src/crypto` | `createToken`、`randomHex`、`sha256Hex` 的转发 |
| `src/signature` | `assertSignatureShape`、`readClientSecrets`、`isSignatureValid` |

**最小装配**：

```ts
const lifecycle = createDeviceAuthLifecycle(config, store)
const verification = createDeviceAuthVerification(config, store, lifecycle)
// 生命周期与校验共享同一份档案缓存与失败计数语义，应由同一装配点创建
```

`config` 见第 9 节 `DeviceAuthConfig`；`store` 见第 9 节 `DeviceAuthStore`。集合名由 `config.collections` 注入，本包不持有具体集合名。

## 2. 生命周期管理

`createDeviceAuthLifecycle(config, store)` 返回 `DeviceAuthLifecycle`，负责配对码占用、设备凭据签发、会话建立与轮换、设备吊销与列表。

### 2.1 API

| 方法 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `issuePairingCode` | `group: string` | `Promise<{ code: string; expiresAt: number }>` | 签发一次性配对码，默认 10 分钟有效，仅以摘要落库 |
| `pairDevice` | `pairingCode: string, deviceName: string` | `Promise<PairingResult>` | 领取配对码并签发设备凭据；设备名按码点清洗至 40 字符 |
| `createSession` | `clientId: string, deviceId: string, ua: string` | `Promise<SessionGrant>` | 为已验签设备签发会话令牌与刷新令牌；UA 清洗后落库 |
| `refreshSession` | `refreshToken: string, ua: string` | `Promise<SessionGrant>` | 用刷新令牌轮换会话；旧会话立即作废 |
| `revokeSession` | `sessionId: string`（令牌 SHA-256 摘要） | `Promise<void>` | 吊销单个会话 |
| `revokeAllSessions` | `clientId: string` | `Promise<void>` | 吊销设备全部活跃会话 |
| `disableClient` | `clientId: string` | `Promise<void>` | 停用设备、失效档案缓存并吊销全部会话 |
| `readClient` | `clientId: string` | `Promise<ClientRecord \| null>` | 读取设备档案，走调用方注入的缓存 |
| `promoteNextSecret` | `clientId: string` | `Promise<boolean>` | 主密钥轮换后，把已就绪的下一槽凭据提升为当前槽 |
| `touchSession` | `sessionId: string, lastSeenAt: number` | `Promise<void>` | 按 60 秒节流更新会话活跃时间 |
| `listDevices` | `group: string, limit: number, cursor: number \| null` | `Promise<readonly DeviceDescriptor[]>` | 按偏移分页列出设备；`limit` 收敛到 1–100，`cursor` 为下一页起始偏移 |
| `ensureActions` | `clientId: string, actions: readonly string[]` | `Promise<boolean>` | 以数组 CAS 追加动作白名单；含空串或裸 `*` 时返回 `false` |

### 2.2 行为约定

- **配对**：码长 8 位，字符集 `A-HJ-NP-Z2-9`；过期判断与「未使用」一并进入原子占位条件；`clientId` 冲突时换号重试，三次失败回滚占位。
- **会话**：会话令牌 2 小时有效，刷新令牌 30 天有效；每设备最多 3 个活跃会话，按最旧优先撤销超额会话。
- **轮换**：先写新会话再撤销旧会话；轮换后 60 秒内重复提交旧刷新令牌按「客户端未收到响应」处理，同一旧令牌仅允许一次安全重试；超出宽限期或重试名额耗尽即吊销该设备全部会话。
- **凭据**：`clientSecret` 与 `refreshToken` 只返回给调用方一次，库中仅保存密文/摘要。
- **写操作**：签发会话、续期、登出、吊销设备前，调用方须先对验签结果执行 `assertNotDegraded`。

## 3. 请求校验

`createDeviceAuthVerification(config, store, lifecycle)` 返回 `DeviceAuthVerification`，提供 A 类签名验签与 B 类会话校验。

### 3.1 API

| 方法 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `verifySignatureRequest` | `input: SignatureRequestInput` | `Promise<AuthContext>` | 校验签名头形状、时间窗、双槽凭据、HMAC、锁定状态、设备动作/账号与 nonce 重放 |
| `verifySessionRequest` | `input: SessionRequestInput` | `Promise<SessionAuthContext>` | 校验 Bearer 会话令牌、设备状态、动作/账号，并异步更新活跃时间 |
| `toSessionId` | `sessionToken: string` | `string` | 会话令牌转 SHA-256 摘要，作为会话文档主键 |
| `isActionAllowed` | `patterns: readonly string[], action: string` | `boolean` | 判断动作是否命中白名单（与第 4 节纯函数一致） |
| `hasIllegalWildcard` | `client: { actions: readonly string[] }` | `boolean` | 判断设备动作配置是否含裸 `*` |

### 3.2 输入与结果类型

| 类型 | 字段 | 用途 |
|---|---|---|
| `SignatureRequestInput` | `clientId, timestamp, nonce, signature, rawBody, clientIp: string \| null, action: string, account: string \| null` | 签名请求入参；`action` 必填，由调用方按路由显式传入；`rawBody` 须为原始请求体 |
| `SessionRequestInput` | `sessionToken: string, action: string, account: string \| null` | 会话请求入参；`action` 必填 |
| `AuthContext` | `kind, client: ClientRecord, session: SessionRecord \| null, bodyDigest: string, isDegraded: boolean` | 校验结果；`isDegraded=true` 表示档案来自过期缓存 |
| `SessionAuthContext` | 继承 `AuthContext`，`kind: 'session'`，`session: SessionRecord` | 会话通道校验结果 |

### 3.3 降级拦截

```ts
assertNotDegraded(context: AuthContext): void
```

`context.isDegraded` 为真时抛 `INTERNAL_ERROR`（HTTP 503、`retryable=true`）；否则直接返回。只用于写操作之前，只读端点无需调用。

### 3.4 校验语义

- 签名规范化串：`[clientId, timestamp, nonce, sha256Hex(rawBody)].join('\n')`；摘要比较走常量时间实现，收到的十六进制签名统一小写。
- 时间戳为秒级，允许窗口由 `config.signatureWindowSeconds` 注入；形状与时间窗失败返回粗粒度文案。
- 失败锁定维度为 `clientId|clientIp`；同一 clientId 的不同来源 IP 独立计数。重放（nonce 冲突）不计入签名失败。
- 设备 `status !== 'active'`、动作含裸 `*`、动作未命中白名单、账号白名单非空且未提供账号，均以 `AUTH_FORBIDDEN` 拒绝。
- 5 个自管理动作（见第 4 节）免于业务动作白名单，但仍要求设备处于 active 状态。

## 4. 授权判定

以下为无状态纯函数，可从主入口直接导入：

| 函数 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `isActionAllowed` | `patterns: readonly string[], action: string` | `boolean` | 动作白名单匹配；裸 `*`、空模式、空动作均不匹配 |
| `hasIllegalWildcard` | `actions: readonly string[]` | `boolean` | 检查动作配置是否含裸 `*`，用于 fail-closed |
| `isAccountAllowed` | `accounts: readonly string[], account: string \| null` | `boolean` | 白名单为空表示不限账号；非空时要求账号显式命中 |

**匹配规则**：

- 精确模式：`pattern === action`。
- 前缀通配：`foo.*` 或 `foo/*` 匹配 `action === 'foo'`、`action.startsWith('foo.')`、`action.startsWith('foo/')`；不匹配 `foobar/x`。
- 自管理动作由 `SELF_SERVICE_ACTIONS` 显式枚举，不做前缀放行：

```ts
import { SELF_SERVICE_ACTIONS } from '../../packages/device-auth/src/constants'

// SELF_SERVICE_ACTIONS.session       = 'device.auth/session'
// SELF_SERVICE_ACTIONS.refresh       = 'device.auth/refresh'
// SELF_SERVICE_ACTIONS.logout        = 'device.auth/logout'
// SELF_SERVICE_ACTIONS.devices       = 'device.auth/devices'
// SELF_SERVICE_ACTIONS.revokeDevice  = 'device.auth/device/revoke'
```

## 5. 失败锁定

`createFailureLockout(options: FailureLockoutOptions)` 返回 `FailureLockout`，状态经注入的 `LockoutStore` 跨实例共享。

### 5.1 选项

| 字段 | 类型 | 用途 |
|---|---|---|
| `store` | `LockoutStore` | 跨实例共享的锁定存储 |
| `namespace` | `string` | 键名前缀，区分不同用途的计数 |
| `failureLimit` | `number` | 达到该失败次数即锁定 |
| `windowMs` | `number` | 失败计数窗口长度 |
| `lockMs` | `number` | 锁定持续时长 |

### 5.2 API

| 方法 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `read` | `key: string` | `Promise<LockoutState>` | 读取锁定截止时间与窗口内失败数；存储不可用时按未锁定返回 |
| `noteFailure` | `key: string` | `Promise<void>` | 记录一次失败，达阈值时写入锁定；存储故障静默降级 |
| `lock` | `key: string, lockedUntil: number` | `Promise<void>` | 直接写入指定截止时间的锁定 |
| `clear` | `key: string` | `Promise<void>` | 删除该键的失败计数与锁定 |
| `clearIfFailCountAtMost` | `key: string, maxFailCount: number` | `Promise<void>` | 仅当失败计数不高于快照值时重置，避免抹掉并发新增的失败 |

`LockoutState` 含 `lockedUntil: number \| null`（未锁定为 `null`）与 `failCount: number`（窗口过期为 `0`）。

## 6. 密码学与签名工具

| 接口 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `parseMasterKey` | `base64Value: string` | `Buffer` | 严格解析 32 字节 base64 主密钥；格式或长度错误抛 `CryptoFormatError` |
| `encryptSecret` | `plaintext: string, key: Buffer` | `string` | AES-256-GCM 加密，输出 `v1:iv:tag:data` |
| `decryptSecret` | `cipherText: string, keys: readonly Buffer[]` | `string` | 按密钥顺序逐槽解密；全部失败抛 `SecretDecryptError` |
| `buildSignatureCanonical` | `clientId: string, timestamp: string, nonce: string, bodyDigest: string` | `string` | 拼接跨端一致的签名规范化串 |

| 错误类 | 触发场景 |
|---|---|
| `CryptoFormatError` | 主密钥或密文格式非法（非规范 base64、版本错误、段数错误） |
| `SecretDecryptError` | 密文损坏、认证标签不匹配或所有主密钥均无法解密 |

从 `src/crypto` 还可导入 `createToken()`、`randomHex(byteLength)`、`sha256Hex(input)`；从 `src/signature` 还可导入 `assertSignatureShape(input, windowSeconds)`、`readClientSecrets(client, masterKeys)`、`isSignatureValid(input, secrets, bodyDigest)`，用于自定义校验流程。

## 7. 错误

`DeviceAuthError` 是本域统一错误类型；`DeviceAuthError.is(error: unknown): boolean` 用于跨 realm 识别。

| 工厂 | 参数 | 返回值 | 默认 HTTP 状态 |
|---|---|---|---|
| `badRequest` | `message: string` | `DeviceAuthError` | 400 |
| `authInvalid` | `message: string` | `DeviceAuthError` | 401 |
| `authForbidden` | `message: string` | `DeviceAuthError` | 403 |
| `rateLimited` | `retryAfterSeconds: number, message: string` | `DeviceAuthError`（`retryable=true`） | 429 |
| `internalError` | `message: string` | `DeviceAuthError` | 500 |

构造 `new DeviceAuthError(init: DeviceAuthErrorInit)` 时可显式指定 `code`、`message`、`status`、`retryable`、`retryAfterSeconds`、`kind`；`status` 超出 100–599 会抛 `TypeError`。公开字段为 `code / status / retryable / retryAfterSeconds / kind`。

错误码默认分类：

| `code` | `kind` | `status` |
|---|---|---|
| `BAD_REQUEST` | `input` | 400 |
| `AUTH_INVALID`、`AUTH_REVOKED` | `auth` | 401 |
| `AUTH_FORBIDDEN` | `authz` | 403 |
| `RATE_LIMITED` | `quota` | 429 |
| `INTERNAL_ERROR`、`CREDENTIAL_INVALID`、`CONFIG_MISSING` | `internal` | 500 |

## 8. 常量

主入口导出 `DEFAULT_DEVICE_ACTIONS`（`['cloudbase/*']`）与 `DEFAULT_DAILY_QUOTA`（`read: 5000, write: 300, upload: 100, publish: 5`）。其余常量从 `src/constants` 导入：

| 常量 | 值 | 用途 |
|---|---|---|
| `SESSION_TTL_SECONDS` | 7200 | 会话令牌有效期 |
| `REFRESH_TTL_SECONDS` | 2592000 | 刷新令牌有效期 |
| `PAIRING_TTL_MS` | 600000 | 配对码有效期 |
| `REFRESH_GRACE_MS` | 60000 | 轮换宽限期 |
| `MAX_SESSIONS_PER_DEVICE` | 3 | 每设备活跃会话上限 |
| `TOUCH_INTERVAL_MS` | 60000 | 活跃时间更新节流 |
| `FAILURE_WINDOW_MS` | 600000 | 失败计数窗口 |
| `LOCK_DURATION_MS` | 900000 | 锁定时长 |
| `MAX_SIGNATURE_FAILURES` | 5 | 签名失败锁定阈值 |
| `NONCE_LENGTH`、`SIGNATURE_LENGTH` | 32、64 | nonce 与签名十六进制长度 |
| `DEVICE_NAME_MAX_LENGTH` | 40 | 设备名清洗上限（码点） |
| `CLIENT_ID_PATTERN`、`TIMESTAMP_PATTERN` | 正则 | 签名头形状校验 |
| `STATUS_BY_CODE` | 映射表 | 错误码到 HTTP 状态 |
| `DEGRADED_STATUS` | 503 | 降级拦截状态 |
| `SELF_SERVICE_ACTIONS` | 对象 | 自管理动作枚举 |

## 9. 配置与适配器

### 9.1 `DeviceAuthConfig`

| 字段 | 类型 | 必填 | 用途 |
|---|---|---|---|
| `masterKeys` | `readonly Buffer[]` | 是 | 主密钥列表，首项为当前密钥，逐槽尝试解密 |
| `signatureWindowSeconds` | `number` | 是 | 签名时间戳允许偏差 |
| `collections` | `DeviceAuthCollections` | 是 | 集合名（`clients`、`pairings`、`sessions`、`nonces`） |
| `lockoutStore` | `LockoutStore` | 是 | 失败锁定存储，必须跨实例共享 |
| `defaultActions` | `readonly string[]` | 否 | 新配对设备的默认动作，缺省用 `DEFAULT_DEVICE_ACTIONS` |
| `listAccountHints` | `(group: string) => Promise<readonly string[]>` | 否 | 配对成功后返回的账号提示 |

### 9.2 `DeviceAuthStore`

| 方法 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `getDoc` | `collection, id: string` | `Promise<Record<string, unknown> \| null>` | 按主键读取文档 |
| `queryDocs` | `collection: string, condition: Record<string, unknown>, options: QueryOptions` | `Promise<Record<string, unknown>[]>` | 条件查询 |
| `countDocs` | `collection: string, condition: Record<string, unknown>` | `Promise<number>` | 条件计数，设备列表用它统计活跃会话 |
| `setDoc` | `collection, id: string, data: Record<string, unknown>` | `Promise<void>` | 写入或覆盖文档 |
| `insertDoc` | `collection, id: string, data: Record<string, unknown>` | `Promise<boolean>` | 原子插入，主键冲突返回 `false` |
| `updateDoc` | `collection, id: string, patch: Record<string, unknown>` | `Promise<number>` | 按主键更新，返回受影响行数 |
| `updateWhere` | `collection: string, condition: Record<string, unknown>, patch: Record<string, unknown>` | `Promise<number>` | 条件更新 |
| `updateWhereGt` | `collection, id, field: string, value: number, patch: Record<string, unknown>, extra?: Record<string, unknown>` | `Promise<number>` | 仅当 `field > value` 且满足 `extra` 时更新，用于配对码原子占位 |
| `appendWhereArray` | `collection, id, field: string, expected: readonly unknown[], values: readonly unknown[]` | `Promise<number>` | 数组 CAS 追加，用于动作白名单 |
| `getClient` | `clientId: string` | `Promise<CacheReadResult<ClientRecord>>` | 读取设备档案；`isDegraded=true` 表示使用过期缓存 |
| `invalidateClientCache` | `clientId: string` | `void` | 失效档案缓存 |

`QueryOptions`：`limit: number`、`skip?: number`、`orderByField?: string`、`orderDirection?: 'asc' \| 'desc'`。
`CacheReadResult<T>`：`record: T \| null`、`isDegraded: boolean`。

### 9.3 `LockoutStore`

| 方法 | 参数 | 返回值 | 用途 |
|---|---|---|---|
| `get` | `id: string` | `Promise<Record<string, unknown> \| null>` | 读取锁定记录 |
| `insert` | `id: string, value: Record<string, unknown>` | `Promise<boolean>` | 建零值记录，已存在返回 `false` |
| `incWhereLessThan` | `id, field: string, delta: number, limit: number` | `Promise<number>` | 仅当 `field < limit` 时自增，返回 1 表示成功 |
| `updateWhereLt` | `id, field: string, value: number, patch: Record<string, unknown>` | `Promise<number>` | 仅当 `field < value` 时更新 |
| `update` | `id: string, patch: Record<string, unknown>` | `Promise<number>` | 无条件更新 |
| `remove` | `id: string` | `Promise<number>` | 删除记录 |

## 10. 类型索引

| 类型 | 用途 |
|---|---|
| `ClientRecord` | 设备档案（标识、组、角色、状态、双槽凭据密文、动作/账号白名单、QPS、日配额） |
| `SessionRecord` | 会话文档（摘要主键、`refreshHash`、有效期、活跃时间、UA） |
| `DailyQuota` | 日配额四档：`read` / `write` / `upload` / `publish` |
| `PairingResult` | 配对结果：`clientId` / `clientSecret` / `accountHints` |
| `SessionGrant` | 会话授予：`sessionToken` / `sessionExpiresIn` / `refreshToken` / `refreshExpiresIn` |
| `DeviceDescriptor` | 设备列表项：`clientId` / `deviceName` / `status` / `lastSeenAt` / `activeSessions` |
| `DeviceAuthCollections` | 集合名：`clients` / `pairings` / `sessions` / `nonces` |
| `LockoutState` | 锁定状态：`lockedUntil` / `failCount` |
| `DeviceAuthErrorCode` | 错误码联合类型 |
| `DeviceAuthErrorKind` | 错误来源分类：`input` / `auth` / `authz` / `quota` / `internal` |
| `DeviceAuthErrorInit` | 错误构造入参 |
| `DeviceAuthErrorPayload` | 与共享包络一致的错误载荷 |
| `QueryOptions` | 列表查询选项 |
| `CacheReadResult<T>` | 带降级标记的读取结果 |
