/**
 * 合并 unit 与 integration 的 v8 覆盖率 JSON，输出汇总统计。
 * 复用约定：v8 provider 的 coverage-final.json 中，每个文件含 statementMap / branchMap / fnMap
 * 以及对应的 s / f / b 计数映射（键为编号，值为命中次数；b 的每个编号对应一个次数数组）。
 * 合并时逐键相加，分支命中按 branchMap 的实际分支数计算。
 * 关键约束：两份报告用不同 SDK 加载方式（桩 vs 真实），但源码路径一致，可直接按键合并。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const projectRoot = typeof process.env['CBF_ROOT'] === 'string' && process.env['CBF_ROOT'].length > 0
    ? path.resolve(process.env['CBF_ROOT'])
    : process.cwd()

const unitPath = path.join(projectRoot, 'coverage-unit', 'coverage-final.json')
const integrationPath = path.join(projectRoot, 'coverage-integration', 'coverage-final.json')
const outputDir = path.join(projectRoot, 'coverage-merged')

function readCoverage(file) {
    try {
        return JSON.parse(readFileSync(file, 'utf8'))
    } catch {
        throw new Error(`缺少覆盖率报告：${file}，请先运行 pnpm run test:coverage:unit 与 test:coverage:integration`)
    }
}

const unit = readCoverage(unitPath)
const integration = readCoverage(integrationPath)
const merged = {}

function cloneCoverage(data) {
    return {
        path: data.path,
        statementMap: data.statementMap,
        fnMap: data.fnMap,
        branchMap: data.branchMap,
        s: { ...data.s },
        f: { ...data.f },
        b: Object.fromEntries(Object.entries(data.b).map(([key, counts]) => [key, [...counts]])),
        meta: data.meta,
    }
}

for (const [file, data] of Object.entries(unit)) {
    merged[file] = cloneCoverage(data)
}

for (const [file, data] of Object.entries(integration)) {
    if (merged[file] === undefined) {
        merged[file] = cloneCoverage(data)
        continue
    }
    const target = merged[file]
    for (const [key, count] of Object.entries(data.s)) {
        target.s[key] = (target.s[key] ?? 0) + count
    }
    for (const [key, count] of Object.entries(data.f)) {
        target.f[key] = (target.f[key] ?? 0) + count
    }
    for (const [key, counts] of Object.entries(data.b)) {
        if (target.b[key] === undefined) {
            target.b[key] = [...counts]
            continue
        }
        for (let index = 0; index < counts.length; index += 1) {
            target.b[key][index] = (target.b[key][index] ?? 0) + counts[index]
        }
    }
}

function summarize(coverage) {
    const result = { lines: { hit: 0, total: 0 }, branches: { hit: 0, total: 0 }, functions: { hit: 0, total: 0 } }
    for (const data of Object.values(coverage)) {
        for (const count of Object.values(data.s)) {
            result.lines.total += 1
            if (count > 0) result.lines.hit += 1
        }
        for (const counts of Object.values(data.b)) {
            for (const count of counts) {
                result.branches.total += 1
                if (count > 0) result.branches.hit += 1
            }
        }
        for (const count of Object.values(data.f)) {
            result.functions.total += 1
            if (count > 0) result.functions.hit += 1
        }
    }
    return result
}

function percentage(summary) {
    return summary.total === 0 ? 0 : (summary.hit / summary.total) * 100
}

const summary = summarize(merged)
const runtimeSummary = summarize(
    Object.fromEntries(Object.entries(merged).filter(([file]) => file.replace(/\\/g, '/').includes('runtime/src/'))),
)
const deviceAuthSummary = summarize(
    Object.fromEntries(Object.entries(merged).filter(([file]) => file.replace(/\\/g, '/').includes('device-auth/src/'))),
)
const sdkSummary = summarize(
    Object.fromEntries(Object.entries(merged).filter(([file]) => file.replace(/\\/g, '/').includes('/sdk/'))),
)

// 阈值基于共享层 unit 实测数据（总计 33.45% / 27.27%，runtime 28.34% / 24.95%，device-auth 43.72% / 33.33%），
// 取略低于实测值以留出运行波动余量，同时保留回归约束力；集成测试只会抬高实际值。
const thresholds = {
    lines: 32,
    branches: 26,
}

const actual = {
    lines: percentage(summary.lines),
    branches: percentage(summary.branches),
}

console.log([
    '合并覆盖率（unit + integration，v8）',
    `总计行覆盖率：${actual.lines.toFixed(2)}%（阈值 ${thresholds.lines}%）`,
    `总计分支覆盖率：${actual.branches.toFixed(2)}%（阈值 ${thresholds.branches}%）`,
    `runtime 行覆盖率：${percentage(runtimeSummary.lines).toFixed(2)}%`,
    `runtime 分支覆盖率：${percentage(runtimeSummary.branches).toFixed(2)}%`,
    `device-auth 行覆盖率：${percentage(deviceAuthSummary.lines).toFixed(2)}%`,
    `device-auth 分支覆盖率：${percentage(deviceAuthSummary.branches).toFixed(2)}%`,
    `sdk 行覆盖率：${percentage(sdkSummary.lines).toFixed(2)}%`,
    `sdk 分支覆盖率：${percentage(sdkSummary.branches).toFixed(2)}%`,
].join('\n'))

mkdirSync(outputDir, { recursive: true })
writeFileSync(path.join(outputDir, 'coverage-final.json'), `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
writeFileSync(
    path.join(outputDir, 'summary.json'),
    `${JSON.stringify({ thresholds, actual, summary, runtimeSummary, deviceAuthSummary, sdkSummary }, null, 2)}\n`,
    'utf8',
)

const failed = actual.lines < thresholds.lines || actual.branches < thresholds.branches
if (failed) {
    process.exitCode = 1
}
