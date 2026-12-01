/**
 * 密码学能力兼容入口：实现已迁移到独立 device-auth 域，本文件只保留公众号原有引用路径。
 * 复用约定：公众号配置、入口与既有测试继续从本模块导入密文、摘要与签名规范化能力。
 * 关键约束：本文件不得再实现 AES-GCM 或主密钥解析逻辑，新能力一律写入 device-auth。
 */
export {
    canonicalJson,
    createRequestId,
    createToken,
    CryptoFormatError,
    decryptSecret,
    digestPrefix,
    encryptSecret,
    hmacSha256Hex,
    isEqualDigest,
    parseMasterKey,
    randomHex,
    SecretDecryptError,
    sha256Hex,
} from '../../../middleware/device/crypto'
export { buildSignatureCanonical } from '../../../middleware/device/signature'
