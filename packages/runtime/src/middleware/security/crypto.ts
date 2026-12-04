/**
 * 安全原语层：摘要、HMAC、随机标识、常量时间比较与规范化 JSON。
 * 复用约定：只依赖 node:crypto，不感知任何业务协议——签名规范化串、会话、密钥加解密等
 * 带业务语义的实现留在各云函数的 lib，本模块只提供可直接复用的密码学原语。
 * 关键约束：摘要比较必须走 isEqualDigest（先比长度再常量时间比较），禁止用 `===`；
 * 随机串一律来自 CSPRNG，不得用 Math.random 生成任何凭据、标识或令牌。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/** 凭据随机串的字节长度：32 字节即 256 位熵 */
const TOKEN_BYTE_LENGTH = 32

/** 请求标识的字节长度：4 字节即 8 位十六进制 */
const REQUEST_ID_BYTE_LENGTH = 4

/**
 * 计算 sha256 十六进制摘要。
 * 校验请求签名时必须传**收到的原始字节**，不能把解析后的对象重新序列化后再摘要。
 */
export function sha256Hex(input: string | Uint8Array): string {
    return createHash('sha256').update(input).digest('hex')
}

/** 计算 HMAC-SHA256 十六进制摘要 */
export function hmacSha256Hex(secret: string | Uint8Array, canonical: string): string {
    return createHmac('sha256', secret).update(canonical, 'utf8').digest('hex')
}

/**
 * 比较两个十六进制摘要串：timingSafeEqual 要求缓冲区等长，故先比长度直接判负。
 * 长度比较本身不是常量时间，长度差异可被观察；对固定长度摘要（sha256 十六进制 64 位）
 * 这没有实际影响，但不要把本函数用于不等长秘密的比较。
 */
export function isEqualDigest(left: string, right: string): boolean {
    if (left.length !== right.length || left.length === 0) {
        return false
    }
    const leftBuffer = Buffer.from(left, 'utf8')
    const rightBuffer = Buffer.from(right, 'utf8')
    if (leftBuffer.length !== rightBuffer.length) {
        return false
    }
    return timingSafeEqual(leftBuffer, rightBuffer)
}

/** 生成指定字节数的随机十六进制串，长度是字节数的两倍 */
export function randomHex(byteLength: number): string {
    return randomBytes(byteLength).toString('hex')
}

/** 生成 32 字节随机凭据（clientSecret / sessionToken / refreshToken 的明文形态） */
export function createToken(): string {
    return randomHex(TOKEN_BYTE_LENGTH)
}

/** 生成 8 位请求标识，贯穿响应与日志 */
export function createRequestId(): string {
    return randomHex(REQUEST_ID_BYTE_LENGTH)
}

/** 取摘要前 8 位，用于日志定位而不暴露完整摘要 */
export function digestPrefix(digest: string): string {
    return digest.slice(0, 8)
}

/**
 * 规范化 JSON：对象键按字典序排列、无多余空白，用于跨端幂等键派生的共同契约。
 * 数组保持原序（顺序是业务语义的一部分），只对对象键排序。
 */
export function canonicalJson(value: unknown): string {
    const serialized = JSON.stringify(sortValue(value))
    // JSON.stringify(undefined/函数/Symbol) 返回 undefined；规范化串必须恒定返回字符串
    return typeof serialized === 'string' ? serialized : 'null'
}

/** 递归排序对象键；非对象值原样返回 */
function sortValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map((item: unknown) => sortValue(item))
    }
    if (value === null || typeof value !== 'object') {
        return value
    }
    const source = value as Record<string, unknown>
    const entries = Object.entries(source).sort(([left], [right]) => {
        if (left < right) {
            return -1
        }
        return left > right ? 1 : 0
    })
    const sorted: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const [key, item] of entries) {
        sorted[key] = sortValue(item)
    }
    return sorted
}
