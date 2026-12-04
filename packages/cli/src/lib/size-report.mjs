/**
 * 体积基线与回归报告：把每个函数的 gzip 体积与 `baseline.json` 对比，按阈值判定告警/超预算。
 * 复用约定：基线只存 gzip 字节数（原始体积随 minify 版本漂移，gzip 更稳定），文件与项目同源、随仓库入库。
 * 关键约束：基线缺失时只提示、不阻断；无基线的新函数标 `new`，不计入超预算；
 * 预算判定以 130% 为硬线、110% 为告警线，与方案 §12.2 一致。
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** 基线文件名（项目根下） */
const BASELINE_FILE = 'baseline.json'

/** 告警线与硬线：相对基线的体积倍率 */
const WARN_RATIO = 1.1
const FAIL_RATIO = 1.3

/**
 * 读取体积基线。
 * @param {string} root 项目根
 * @returns {{ generatedBy: string, functions: Record<string, { indexGzipBytes: number, serverGzipBytes: number | null }> } | null}
 */
export function readBaseline(root) {
    const baselinePath = path.join(root, BASELINE_FILE)
    if (!existsSync(baselinePath)) {
        return null
    }
    let parsed
    try {
        parsed = JSON.parse(readFileSync(baselinePath, 'utf8'))
    } catch {
        // 基线损坏不应让构建失败：视为无基线，所有指标标 new
        return null
    }
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed.functions)
        && parsed.functions !== null && typeof parsed.functions === 'object'
        ? parsed
        : null
}

/**
 * 写入体积基线。
 * @param {string} root 项目根
 * @param {readonly Record<string, unknown>[]} functions buildAll 的返回
 */
export function writeBaseline(root, functions) {
    const entries = Object.create(null)
    for (const item of functions) {
        entries[item.name] = {
            indexGzipBytes: item.indexGzipBytes,
            // 无产物指标不写 null：避免基线长期保留不可比值
            ...(typeof item.serverGzipBytes === 'number' ? { serverGzipBytes: item.serverGzipBytes } : {}),
        }
    }
    const payload = { generatedBy: 'cbf build --update-baseline', functions: entries }
    const baselinePath = path.join(root, BASELINE_FILE)
    const tempPath = `${baselinePath}.${process.pid}.tmp`
    writeFileSync(tempPath, `${JSON.stringify(payload, null, 4)}\n`, 'utf8')
    renameSync(tempPath, baselinePath)
}

/** 计算单条指标的对比结果 */
function compareMetric(metric, name, currentBytes, baselineEntry) {
    const baselineBytes = baselineEntry === undefined || baselineEntry === null
        ? undefined
        : metric === 'index' ? baselineEntry.indexGzipBytes : baselineEntry.serverGzipBytes
    if (typeof baselineBytes !== 'number' || baselineBytes <= 0) {
        return { name, metric, baselineBytes: null, currentBytes, ratio: null, status: 'new' }
    }
    const ratio = currentBytes / baselineBytes
    const status = ratio > FAIL_RATIO ? 'fail' : ratio > WARN_RATIO ? 'warn' : 'ok'
    return { name, metric, baselineBytes, currentBytes, ratio, status }
}

/**
 * 对比当前体积与基线。
 * @param {readonly Record<string, unknown>[]} functions buildAll 的返回
 * @param {{ functions: Record<string, unknown> } | null} baseline 基线，缺失时全部标 new
 * @returns {Array<Record<string, unknown>>}
 */
export function compareSizes(functions, baseline) {
    const rows = []
    for (const item of functions) {
        if (typeof item.indexGzipBytes === 'number') {
            rows.push(compareMetric('index', item.name, item.indexGzipBytes, baseline?.functions[item.name]))
        }
        if (typeof item.serverGzipBytes === 'number') {
            rows.push(compareMetric('server', item.name, item.serverGzipBytes, baseline?.functions[item.name]))
        }
    }
    return rows
}

/** 人类可读的一行 */
function formatRow(row) {
    const current = `${(row.currentBytes / 1024).toFixed(1)} KiB`
    if (row.status === 'new') {
        return `  ${row.name.padEnd(12)} ${row.metric.padEnd(6)} 基线缺失          当前 ${current}`
    }
    const baseline = `${(row.baselineBytes / 1024).toFixed(1)} KiB`
    const percent = `${((row.ratio - 1) * 100 >= 0 ? '+' : '') + ((row.ratio - 1) * 100).toFixed(1)}%`
    const mark = row.status === 'fail' ? '✖' : row.status === 'warn' ? '!' : '✔'
    return `  ${mark} ${row.name.padEnd(12)} ${row.metric.padEnd(6)} ${baseline.padStart(9)} → ${current.padStart(9)}  ${percent}`
}

/**
 * 渲染体积报告。
 * @param {readonly Record<string, unknown>[]} rows compareSizes 的结果
 * @param {boolean} hasBaseline 是否存在基线
 * @returns {string[]}
 */
export function renderReport(rows, hasBaseline) {
    if (rows.length === 0) {
        return ['[sizes] 无可对比的产物体积']
    }
    const lines = []
    lines.push(hasBaseline ? '[sizes] 与 baseline.json 对比（告警 >110%，超预算 >130%）' : '[sizes] 未找到 baseline.json：执行 cbf build --update-baseline 建立基线')
    for (const row of rows) {
        lines.push(formatRow(row))
    }
    const failed = rows.filter((row) => row.status === 'fail').length
    const warned = rows.filter((row) => row.status === 'warn').length
    lines.push(`[sizes] 共 ${rows.length} 项：超预算 ${failed} 项，告警 ${warned} 项`)
    return lines
}
