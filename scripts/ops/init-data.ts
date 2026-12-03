/**
 * 初始化数据：写入一个应急 / 脚本用的客户端与一个公众号账号（明文进内存，落库前加密）。
 * 复用约定：与云函数共用 crypto 与集合常量，密文格式与运行期解密一致；授权列表逐个写出前缀，
 * 不使用裸 `*`（6.3 明令不接受）。
 * 关键约束：clientSecret 与 AppSecret 只在终端显示一次；群发、客服消息等预留动作不写进授权列表；
 * **账号别名必须等于 AppID**——插件侧按「别名 = AppID」的约定定位云端账号，填成别的值会导致调用报
 * ACCOUNT_NOT_FOUND。
 * 运行方式：`pnpm --dir cloudbase exec tsx scripts/ops/init-data.ts <clientId> <deviceName> <accountAlias> <appid> [appSecret]`
 */
import { getPrimaryMasterKey } from '../../cloudfunctions/wechat/lib/config'
import { COLLECTIONS } from '../../cloudfunctions/wechat/lib/constants'
import { logEvent } from '../../cloudfunctions/wechat/lib/logger'
import { setDoc } from '../../cloudfunctions/wechat/lib/repository'
import { SHARED_COLLECTIONS } from '../../packages/runtime/src/shared/collections'
import { createRequestId, createToken, encryptSecret } from '../../packages/wechat-auth/src/crypto'

const [clientId, deviceName, accountAlias, appid, appSecret] = process.argv.slice(2)

if (
    clientId === undefined ||
    deviceName === undefined ||
    accountAlias === undefined ||
    appid === undefined
) {
    console.error(
        '用法：tsx scripts/ops/init-data.ts <clientId> <deviceName> <accountAlias> <appid> [appSecret]\n' +
            '注意：accountAlias 必须填成与 appid 相同的值，插件侧按「别名 = AppID」定位云端账号。',
    )
    process.exit(1)
}

const masterKey = getPrimaryMasterKey()
const clientSecret = createToken()
const now = Date.now()

await setDoc(SHARED_COLLECTIONS.clients, clientId, {
    deviceId: `script-${clientId}`,
    group: 'home',
    role: 'owner',
    deviceName,
    status: 'active',
    secretCipher: encryptSecret(clientSecret, masterKey),
    secretCipherNext: null,
    // 逐个写出前缀，不使用裸 `*`
    actions: [
        'menu.*',
        'draft.*',
        'freepublish.*',
        'material.*',
        'datacube.*',
        'comment.*',
        'user.*',
        'tag.*',
        'qrcode.*',
        'showqrcode',
    ],
    accounts: [accountAlias],
    qps: 5,
    burst: 10,
    dailyQuota: { read: 5000, write: 300, upload: 100, publish: 5 },
    failedAttempts: 0,
    createdAt: now,
    lastSeenAt: null,
})

if (appSecret !== undefined && appSecret.length > 0) {
    await setDoc(COLLECTIONS.accounts, accountAlias, {
        appid,
        secretCipher: encryptSecret(appSecret, masterKey),
        verified: true,
        status: 'active',
        note: '主号',
        createdAt: now,
    })
}

await logEvent({
    eventType: 'audit',
    requestId: createRequestId(),
    clientId,
    account: accountAlias,
    action: 'script.init-data',
    clientIp: null,
    detail: `初始化客户端 ${clientId} 与账号 ${accountAlias}`,
})

console.log(`客户端 ${clientId} 已写入，clientSecret（只显示这一次）：${clientSecret}`)
if (appSecret === undefined || appSecret.length === 0) {
    console.log(`账号 ${accountAlias} 未写入（未提供 AppSecret），可稍后用 encrypt-secret.ts 生成密文后手工写入`)
}
