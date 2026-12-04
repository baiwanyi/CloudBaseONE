/**
 * 设备鉴权域统一出口：组装生命周期与校验服务，供云函数引用。
 * 复用约定：调用方只经本入口创建设备鉴权能力，数据库访问通过 DeviceAuthStore 注入，
 * 环境变量只在各云函数自己的 lib/config.ts 读取；域内不引用任何业务云函数。
 * 关键约束：返回的生命周期与校验服务共享同一份缓存与失败计数语义，禁止调用方各自创建实例。
 */
export { DeviceAuthError, authForbidden, authInvalid, badRequest, internalError, rateLimited } from './errors'
export { CryptoFormatError, SecretDecryptError, decryptSecret, encryptSecret, parseMasterKey } from './crypto'
export { isAccountAllowed, isActionAllowed, hasIllegalWildcard } from './authorization'
export { buildSignatureCanonical } from './signature'
export { createDeviceAuthLifecycle, type DeviceAuthLifecycle } from './service'
export { assertNotDegraded, createDeviceAuthVerification, type DeviceAuthVerification } from './verify'
export { createFailureLockout, type FailureLockout, type FailureLockoutOptions } from './lockout'
export { DEFAULT_DAILY_QUOTA, DEFAULT_DEVICE_ACTIONS } from './constants'
export type {
    AuthContext,
    CacheReadResult,
    ClientRecord,
    DailyQuota,
    DeviceAuthErrorInit,
    DeviceAuthCollections,
    DeviceAuthConfig,
    DeviceAuthErrorCode,
    DeviceAuthErrorKind,
    DeviceAuthErrorPayload,
    DeviceAuthStore,
    DeviceDescriptor,
    LockoutState,
    LockoutStore,
    PairingResult,
    QueryOptions,
    SessionAuthContext,
    SessionGrant,
    SessionRecord,
    SessionRequestInput,
    SignatureRequestInput,
} from './types'
