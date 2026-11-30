/**
 * 云函数规范自检：把 cloudbase/README.md「云函数规范」里的约定固化为可执行检查。
 * 复用约定：只依赖 Node 内置模块，与 build/verify 同置 scripts/；可作为 CLI 单独运行，
 * 也可在 CI 中先于 build 执行，失败即阻断流水线。
 * 关键约束：检查偏「结构可判定」而非语义分析——配置收口只允许 lib/config.ts，
 * 包络构造禁止 ok 与 requestId 同行手写；新增豁免须在 README 写明理由，不得静默跳过。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateTemplates } from '../template/template.mjs'

const scriptsDir = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(scriptsDir, '../..')
const functionsRoot = path.join(projectRoot, 'cloudfunctions')
const sharedRoot = path.join(projectRoot, 'shared')
const templatesRoot = path.join(projectRoot, 'skills', 'cloudfunctions', 'templates')

/** 函数目录必需文件：README 用于写清接口与限制，缺失视为未接入完成 */
const REQUIRED_FILES = ['index.ts', 'package.json', 'tsconfig.json', 'README.md']

/** 允许读取 process.env 的唯一文件（相对函数目录） */
const ENV_READER = path.join('lib', 'config.ts')

/** 递归收集指定后缀的文件（相对路径） */
function listSourceFiles(directory, collected = []) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const fullPath = path.join(directory, entry.name)
        if (entry.isDirectory()) {
            listSourceFiles(fullPath, collected)
        } else if (entry.isFile() && entry.name.endsWith('.ts')) {
            collected.push(fullPath)
        }
    }
    return collected
}

/** 判断是否为注释行：单行注释与块注释续行都跳过，避免把说明文字当成违规 */
function isCommentLine(line) {
    const trimmed = line.trim()
    return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')
}

/** 收集一次违规：文件、行号与原因 */
function collectViolations(files, predicate) {
    const violations = []
    for (const file of files) {
        const lines = readFileSync(file, 'utf8').split(/\r?\n/u)
        lines.forEach((line, index) => {
            if (isCommentLine(line)) {
                return
            }
            const reason = predicate(line)
            if (reason !== null) {
                violations.push({ file, line: index + 1, reason })
            }
        })
    }
    return violations
}

/** 规则 1：函数目录结构完整（模板目录同样要求四件套） */
function checkStructure() {
    const problems = []
    const directories = readdirSync(functionsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    for (const name of directories) {
        const directory = path.join(functionsRoot, name)
        const isTemplate = name.startsWith('_')
        if (!isTemplate && !existsSync(path.join(directory, 'index.ts'))) {
            problems.push(`${name}：缺少 index.ts（不参与构建的目录请以下划线或点开头）`)
            continue
        }
        const missing = REQUIRED_FILES.filter((file) => !existsSync(path.join(directory, file)))
        if (missing.length > 0) {
            problems.push(`${name}：缺少 ${missing.join('、')}`)
        }
    }
    return problems
}

/** 规则 2：process.env 只能在 lib/config.ts 读取 */
function checkEnvReader() {
    const problems = []
    for (const name of readdirSync(functionsRoot, { withFileTypes: true }).map((entry) => entry.name)) {
        const directory = path.join(functionsRoot, name)
        if (!statSync(directory).isDirectory()) {
            continue
        }
        for (const file of listSourceFiles(directory)) {
            if (path.relative(directory, file) === ENV_READER) {
                continue
            }
            const hits = collectViolations([file], (line) => (line.includes('process.env') ? '直接读取 process.env' : null))
            for (const hit of hits) {
                problems.push(`${path.relative(projectRoot, hit.file)}:${hit.line} ${hit.reason}（应经 lib/config.ts 收口）`)
            }
        }
    }
    return problems
}

/** 规则 3：入口不得手写六字段包络（ok 与 requestId 同行出现即判定） */
function checkEnvelopeUsage() {
    const problems = []
    for (const name of readdirSync(functionsRoot, { withFileTypes: true }).map((entry) => entry.name)) {
        const directory = path.join(functionsRoot, name)
        if (!statSync(directory).isDirectory()) {
            continue
        }
        const hits = collectViolations(listSourceFiles(directory), (line) => {
            const writesEnvelope = /ok:\s*(true|false)/u.test(line) && line.includes('requestId')
            return writesEnvelope ? '手写响应包络' : null
        })
        for (const hit of hits) {
            problems.push(`${path.relative(projectRoot, hit.file)}:${hit.line} ${hit.reason}（应使用 shared/envelope 的构造器）`)
        }
    }
    return problems
}

/** 规则 4：共享层不得反向依赖传输层或业务函数 */
function checkSharedBoundary() {
    if (!existsSync(sharedRoot)) {
        return ['shared/ 目录不存在']
    }
    const problems = []
    const forbidden = [/from\s+'\.\.\/middleware/u, /from\s+'\.\.\/cloudfunctions/u]
    for (const file of listSourceFiles(sharedRoot)) {
        const content = readFileSync(file, 'utf8')
        for (const pattern of forbidden) {
            if (pattern.test(content)) {
                problems.push(`${path.relative(projectRoot, file)}：共享层不得引用 ${pattern.source}`)
            }
        }
    }
    return problems
}

/** 规则 5：模板必须走共享层（防止模板把旧写法复制到新函数） */
function checkTemplateUsage() {
    if (!existsSync(templatesRoot)) {
        return ['templates/ 目录不存在']
    }
    const entries = readdirSync(templatesRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    if (entries.length === 0) {
        return ['templates/ 下没有任何模板目录']
    }
    const problems = []
    for (const entry of entries) {
        const templateIndex = path.join(templatesRoot, entry.name, 'index.ts')
        if (!existsSync(templateIndex)) {
            problems.push(`templates/${entry.name}：缺少 index.ts`)
            continue
        }
        const content = readFileSync(templateIndex, 'utf8')
        for (const required of ['shared/envelope', 'shared/error-normalizer', 'shared/request-log', 'createHttpFunction']) {
            if (!content.includes(required)) {
                problems.push(`templates/${entry.name}/index.ts 未使用 ${required}`)
            }
        }
    }
    return problems
}

/** 规则 6：函数目录命名（小写、可含连字符；模板以下划线开头） */
function checkNaming() {
    const problems = []
    for (const entry of readdirSync(functionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
            continue
        }
        if (!/^[a-z][a-z0-9-]*$/u.test(entry.name) && !entry.name.startsWith('_')) {
            problems.push(`${entry.name}：目录名应为小写字母/数字/连字符，或以下划线开头表示不部署`)
        }
    }
    return problems
}

/**
 * 规则 7：函数之间不得相互引用。
 * 按 import 说明符解析真实路径后判断是否落在其它函数目录内，避免误判 shared/middleware；
 * 共享能力应上收到 shared/，无法共享的字段（如业务动作数量）从响应里移除。
 */
function checkFunctionIsolation() {
    const problems = []
    const functionNames = readdirSync(functionsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
    for (const name of functionNames) {
        const directory = path.join(functionsRoot, name)
        for (const file of listSourceFiles(directory)) {
            const content = readFileSync(file, 'utf8')
            const importPattern = /from\s+'([^']+)'/gu
            let matched = importPattern.exec(content)
            while (matched !== null) {
                const specifier = matched[1]
                if (specifier.startsWith('.')) {
                    const resolved = path.resolve(path.dirname(file), specifier)
                    const relativeToFunctions = path.relative(functionsRoot, resolved)
                    const targetFunction = relativeToFunctions.split(path.sep)[0] ?? ''
                    if (
                        !relativeToFunctions.startsWith('..')
                        && targetFunction !== name
                        && functionNames.includes(targetFunction)
                    ) {
                        problems.push(`${path.relative(projectRoot, file)}：引用了其它云函数 ${targetFunction}（应上收到 shared/）`)
                    }
                }
                matched = importPattern.exec(content)
            }
        }
    }
    return problems
}

/**
 * 规则 8：package.json 清单有效。
 * 必须可解析、非模板目录的 name 与目录名一致、main 若声明则指向真实存在的文件——
 * 早期「单文件产物」布局曾残留 `../../dist/<fn>.js` 这类死链，纯结构检查抓不到，只能靠规则兜住。
 * 模板目录跳过 name 校验（模板改名是预期行为），但仍校验 main。
 */
function checkManifest() {
    const problems = []
    for (const entry of readdirSync(functionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
            continue
        }
        const name = entry.name
        const directory = path.join(functionsRoot, name)
        const manifestPath = path.join(directory, 'package.json')
        if (!existsSync(manifestPath)) {
            continue
        }
        let manifest
        try {
            manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
        } catch (error) {
            problems.push(`${name}/package.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
            continue
        }
        if (!name.startsWith('_') && manifest.name !== name) {
            problems.push(`${name}/package.json 的 name 为 ${JSON.stringify(manifest.name)}，应与目录名一致`)
        }
        if (typeof manifest.main === 'string' && !existsSync(path.resolve(directory, manifest.main))) {
            problems.push(`${name}/package.json 的 main 指向不存在的文件：${manifest.main}`)
        }
    }
    return problems
}

/** 执行全部规则并输出结果 */
const RULES = [
    ['目录结构', checkStructure],
    ['配置收口', checkEnvReader],
    ['包络构造', checkEnvelopeUsage],
    ['共享层边界', checkSharedBoundary],
    ['模板规范', checkTemplateUsage],
    ['目录命名', checkNaming],
    ['函数间隔离', checkFunctionIsolation],
    ['清单有效性', checkManifest],
    ['模板注册表', validateTemplates],
]

let failed = 0
for (const [label, check] of RULES) {
    const problems = check()
    if (problems.length === 0) {
        console.log(`✔ ${label}`)
        continue
    }
    failed += problems.length
    console.log(`✖ ${label}`)
    for (const problem of problems) {
        console.log(`   - ${problem}`)
    }
}
console.log(`\n[standards] ${RULES.length} 项规则，问题 ${failed} 处`)
process.exitCode = failed === 0 ? 0 : 1
