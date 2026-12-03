/**
 * 签发一次性配对码：生成 8 位码并写入 `cb_pairings`（库里只存 sha256），明文只在终端显示一次。
 * 复用约定：与云函数共用 issuePairingCode，保证「码的算法、TTL、落库形态」与校验侧一致。
 * 关键约束：配对码不落日志、不进审计详情；明文只在终端输出一次。
 * 运行方式：`pnpm --dir cloudbase exec tsx scripts/ops/issue-pairing-code.ts [group]`
 */
import { issuePairingCode } from '../../cloudfunctions/cloudbase/lib/deviceAuth'

const group = process.argv[2] ?? 'home'
const { code, expiresAt } = await issuePairingCode(group)

console.log(`配对码：${code}`)
console.log(`有效期：${new Date(expiresAt).toISOString()}（10 分钟内使用，仅显示这一次）`)
