/**
 * 定时触发器同步辅助：解析云端函数详情中的 timer 触发器、计算差异并执行创建/删除命令。
 * 复用约定：期望值来自根 cloudbaserc 的 triggers，CLI 命令经注入的 run 回调执行，便于单测；
 * 只管理 Type 为 timer 的触发器，其它类型触发器不触碰。
 * 关键约束：平台没有更新触发器 API，cron 变更采用先删后建，删除失败时跳过同名创建以免冲突；
 * 只删除配置中不再声明的或名称相同但 cron 已变更的 timer 触发器；详情结构不符直接抛错，不静默清空。
 */

/**
 * 从根 cloudbaserc 提取每个函数的定时触发器期望。
 * @param {unknown} rootConfig 已解析的根配置
 * @returns {Map<string, Array<{ name: string, schedule: string }>>}
 */
export function readTimerTriggerPlans(rootConfig) {
    if (rootConfig === null || typeof rootConfig !== 'object' || !Array.isArray(rootConfig.functions)) {
        throw new Error('[deploy] 根 cloudbaserc.json 结构不完整，无法读取定时触发器配置')
    }
    const plans = new Map()
    for (const fn of rootConfig.functions) {
        if (fn === null || typeof fn !== 'object' || typeof fn.name !== 'string') {
            throw new Error('[deploy] 根 cloudbaserc.json 存在缺少 name 的函数条目')
        }
        const triggers = Array.isArray(fn.triggers) ? fn.triggers : []
        const timers = []
        for (const trigger of triggers) {
            if (trigger === null || typeof trigger !== 'object' || trigger.type !== 'timer') continue
            if (typeof trigger.name !== 'string' || trigger.name.length === 0
                || typeof trigger.config !== 'string' || trigger.config.length === 0) {
                throw new Error(`[deploy] 函数 ${fn.name} 的 timer 触发器配置缺少 name 或 config，请重新执行 build`)
            }
            timers.push({ name: trigger.name, schedule: trigger.config })
        }
        plans.set(fn.name, timers)
    }
    return plans
}

/**
 * 解析 fn detail 返回对象中的 timer 触发器列表。
 * @param {unknown} detail `tcb fn detail --json` 输出的详情对象
 * @param {string} functionName 函数名，仅用于错误信息
 * @returns {Array<{ name: string, schedule: string }>}
 */
export function parseDetailTimerTriggers(detail, functionName) {
    if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) {
        throw new Error(`[deploy] 函数 ${functionName} 详情结构无法识别，已中止定时触发器同步`)
    }
    const triggers = Array.isArray(detail.Triggers) ? detail.Triggers : []
    const timers = []
    for (const trigger of triggers) {
        if (trigger === null || typeof trigger !== 'object') continue
        if (typeof trigger.Type !== 'string' || trigger.Type.toLowerCase() !== 'timer') continue
        if (typeof trigger.TriggerName !== 'string' || typeof trigger.TriggerDesc !== 'string') {
            throw new Error(`[deploy] 函数 ${functionName} 的定时触发器结构无法识别，已中止同步`)
        }
        timers.push({ name: trigger.TriggerName, schedule: trigger.TriggerDesc })
    }
    return timers
}

/**
 * 归一 cron 表达式：去首尾空白并合并空白，只用于等价比较，不改变实际下发值。
 * @param {string} expression cron 表达式
 * @returns {string}
 */
export function normalizeCron(expression) {
    return expression.trim().replace(/\s+/gu, ' ')
}

/**
 * 计算定时触发器差异：删除配置已移除或 cron 变更的旧触发器，创建缺失或变更后的触发器。
 * @param {ReadonlyArray<{ name: string, schedule: string }>} existing 云端现有 timer 触发器
 * @param {ReadonlyArray<{ name: string, schedule: string }>} expected 配置期望的 timer 触发器
 * @returns {{ deletes: string[], creates: Array<{ name: string, schedule: string }>, kept: Array<{ name: string, schedule: string }> }}
 */
export function diffTimerTriggers(existing, expected) {
    const expectedByName = new Map(expected.map((trigger) => [trigger.name, trigger]))
    const existingByName = new Map(existing.map((trigger) => [trigger.name, trigger]))
    const deletes = []
    const creates = []
    const kept = []
    for (const current of existing) {
        const wanted = expectedByName.get(current.name)
        if (wanted === undefined || normalizeCron(wanted.schedule) !== normalizeCron(current.schedule)) {
            deletes.push(current.name)
        }
    }
    for (const trigger of expected) {
        const current = existingByName.get(trigger.name)
        if (current !== undefined && normalizeCron(current.schedule) === normalizeCron(trigger.schedule)) {
            kept.push(trigger)
        } else {
            creates.push(trigger)
        }
    }
    return { deletes, creates, kept }
}

/**
 * 按差异执行触发器删除与创建命令。
 * @param {{
 *   functionName: string,
 *   envId: string,
 *   existing: ReadonlyArray<{ name: string, schedule: string }>,
 *   expected: ReadonlyArray<{ name: string, schedule: string }>,
 *   run: (args: string[]) => boolean | Promise<boolean>,
 * }} options
 * @returns {Promise<{ ok: boolean, created: string[], deleted: string[], kept: string[] }>}
 */
export async function applyTimerTriggerDiff(options) {
    const { functionName, envId, existing, expected, run } = options
    const diff = diffTimerTriggers(existing, expected)
    const summary = {
        ok: true,
        created: [],
        deleted: [],
        kept: diff.kept.map((trigger) => trigger.name),
    }
    const failedDeletes = new Set()
    for (const name of diff.deletes) {
        const isDeleted = await run(['fn', 'trigger', 'delete', functionName, name, '-e', envId])
        if (isDeleted) {
            summary.deleted.push(name)
        } else {
            failedDeletes.add(name)
            summary.ok = false
        }
    }
    for (const trigger of diff.creates) {
        // 同名旧触发器未删除成功时跳过创建：避免再次失败或产生不确定状态
        if (failedDeletes.has(trigger.name)) continue
        const isCreated = await run([
            'fn', 'trigger', 'create', functionName,
            '--trigger-name', trigger.name,
            '--cron', trigger.schedule,
            '-e', envId,
        ])
        if (isCreated) {
            summary.created.push(trigger.name)
        } else {
            summary.ok = false
        }
    }
    return summary
}
