/**
 * 旧设备动作回填：为已配对设备追加 `cloudbase/*`，使云开发信息读取无需重新配对。
 * 复用约定：集合名取自 cloudbase 函数常量，仅追加缺失动作，不修改其它字段；幂等可重复执行。
 * 关键约束：凭证只从运维环境变量读取，不打印密钥、令牌或完整设备档案；执行结果只输出更新条数。
 * 运行方式：`CLOUDBASE_OPS_MODE=1 pnpm --dir cloudbase exec tsx scripts/ops/backfill-device-actions.ts`
 */
import { CLOUDBASE_COLLECTIONS } from '../../cloudfunctions/cloudbase/lib/constants'
import { CloudBaseApp, DatabaseService } from '../../sdk'

/** 目标集合与动作 */
const COLLECTION = CLOUDBASE_COLLECTIONS.clients
const ACTION = 'cloudbase/*'
const BATCH_SIZE = 200

/** 读取必填运维环境变量 */
function readRequired(name: string): string {
    const value = process.env[name]
    if (value === undefined || value.trim().length === 0) {
        throw new Error(`缺少运维环境变量 ${name}`)
    }
    return value.trim()
}

/** 读取索引页 */
async function readPage(db: DatabaseService, skip: number): Promise<Record<string, unknown>[]> {
    const result = await db.collection(COLLECTION).where({}).skip(skip).limit(BATCH_SIZE).get()
    return result.data
}

/** 主流程：逐页扫描并追加缺失动作 */
async function main(): Promise<void> {
    const envId = readRequired('CLOUDBASE_ENV_ID')
    const secretId = readRequired('TENCENTCLOUD_SECRETID')
    const secretKey = readRequired('TENCENTCLOUD_SECRETKEY')
    const app = CloudBaseApp.getInstance({ env: envId, secretId, secretKey })
    const db = new DatabaseService(app)
    let skip = 0
    let updated = 0
    while (true) {
        const rows = await readPage(db, skip)
        if (rows.length === 0) break
        for (const row of rows) {
            const id = row['_id']
            const rawActions = row['actions']
            if (typeof id !== 'string' || !Array.isArray(rawActions)) continue
            const actions: unknown[] = rawActions
            const normalized = actions.filter((item): item is string => typeof item === 'string')
            if (normalized.some((item) => item === ACTION)) continue
            const result = await db.collection(COLLECTION).doc(id).update({ $set: { actions: [...normalized, ACTION] } })
            updated += result.updated
        }
        skip += rows.length
    }
    console.log(`设备动作回填完成：新增 ${updated} 台设备的 ${ACTION} 权限`)
}

await main()
