/**
 * 加密密钥：把明文（clientSecret / AppSecret）用主密钥加密成 `v1:iv:tag:data`。
 * 复用约定：与云函数共用同一套 crypto 与 config，保证密文格式与运行期解密完全一致。
 * 关键约束：明文只经命令行参数传入，不落盘、不进日志；密文可安全写入集合。
 * 运行方式：`pnpm --dir cloudbase exec tsx scripts/ops/encrypt-secret.ts <明文>`
 */
import { getPrimaryMasterKey } from '../../cloudfunctions/wechat/lib/config'
import { encryptSecret } from '../../cloudfunctions/wechat/lib/crypto'

const plaintext = process.argv[2]

if (plaintext === undefined || plaintext.length === 0) {
    console.error('用法：tsx scripts/ops/encrypt-secret.ts <明文>')
    process.exit(1)
}

const cipherText = encryptSecret(plaintext, getPrimaryMasterKey())
console.log(cipherText)
