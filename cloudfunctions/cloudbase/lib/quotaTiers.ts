/**
 * 设备日配额的档位映射：动作名 → read / write / upload / publish。
 * 复用约定：档位名与 ClientRecord.dailyQuota 的键严格一致，供 quotaGuard 与测试共用；
 * 本模块只含纯数据与纯函数，不触碰存储与 SDK，可被单测直接加载。
 * 关键约束：未登记的动作一律归 write（最严档位），新增端点不会因为漏登记而绕过配额；
 * 配对（device.auth/pair）不在表内——它发生在设备身份建立之前，由配对频次而非设备配额保护。
 */
import type { ClientRecord } from '../../../packages/device-auth/src'

/** 配额档位：与设备档案 dailyQuota 的键完全一致 */
export type QuotaTierName = keyof ClientRecord['dailyQuota']

/** 档位中文名：用于配额耗尽文案 */
export const TIER_LABELS: Readonly<Record<QuotaTierName, string>> = {
    read: '读取',
    write: '写入',
    upload: '上传',
    publish: '发布',
}

/** 动作到档位的映射：只读端点必须命中 read，否则会快速耗尽 write 额度 */
const ACTION_TIERS: ReadonlyMap<string, QuotaTierName> = new Map([
    ['device.auth/devices', 'read'],
    ['cloudbase/info', 'read'],
    ['device.auth/session', 'write'],
    ['device.auth/refresh', 'write'],
    ['device.auth/logout', 'write'],
    ['device.auth/device/revoke', 'write'],
])

/**
 * 查询动作所属档位。
 * @param action 已归一的动作名，如 device.auth/devices
 */
export function tierOfAction(action: string): QuotaTierName {
    return ACTION_TIERS.get(action) ?? 'write'
}
